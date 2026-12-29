// B-19 chat end-to-end driver: builds a throwaway crate around
// tests/b19/chat-e2e.rs, links the room/protocol/transport crates from this
// checkout or B19_ROOM, runs the real WebTransport chat flow and writes the evidence.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const room = resolve(process.env.B19_ROOM || root);
const certs = resolve(process.env.B19_CERTS || join(room, 'local-data', 'certs', 'quic'));
const pauseAfter = process.env.B19_PAUSE_AFTER || '1';
assert.ok(['1', '2'].includes(pauseAfter), 'B19_PAUSE_AFTER must be 1 or 2');
const interval = process.env.B19_INTERVAL_MS || '205';
assert.ok(['205', '260'].includes(interval), 'B19_INTERVAL_MS must be 205 or 260');
for (const name of ['sgl-protocol', 'sgl-transport', 'sgl-room']) {
  assert.ok(existsSync(join(room, 'crates', name, 'Cargo.toml')), `${name} is required in ${room}`);
}
assert.ok(existsSync(join(certs, 'ca.pem')), `missing ca.pem in ${certs}`);
assert.ok(existsSync(join(certs, 'server.pem')), `missing server.pem in ${certs}`);

const cases = [
  'two_clients_meet_in_one_room_player_phase',
  'open_bound_generation_and_seats',
  'handshake_1_2_1_forwarded_once_without_relay',
  'records_forwarded_with_exactly_one_queued_and_one_written',
  'game_command_during_chat_is_applied_without_chat_budget',
  'duplicate_and_stale_records_are_dropped_silently',
  'chat_stream_close_ends_generation_and_reopens',
  'backpressure_limit_reject',
];

assert.ok(existsSync(join(room, 'crates/sgl-room/src/wire.rs')),
  'Use a wired checkout or point B19_ROOM at a combined candidate (see B-19.3b).');

const base = join(root, 'artifacts', 'b19-chat');
mkdirSync(base, { recursive: true });
const work = mkdtempSync(join(base, 'run-'));
const quote = (...args) => JSON.stringify(join(...args));
const env = {
  ...process.env,
  CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || join(base, 'target'),
  B19_CERTS: certs,
  B19_PAUSE_AFTER: pauseAfter,
  B19_INTERVAL_MS: interval,
};

copyFileSync(join(room, 'Cargo.lock'), join(work, 'Cargo.lock'));
writeFileSync(
  join(work, 'Cargo.toml'),
  `[workspace]
[package]
name = "b19-chat"
version = "0.1.0"
edition = "2024"
publish = false
[[test]]
name = "chat_e2e"
path = ${quote(root, 'tests/b19/chat-e2e.rs')}
[dependencies]
anyhow = "1"
serde_json = "1"
tokio = { version = "1", features = ["io-util", "macros", "rt", "rt-multi-thread", "sync", "time"] }
rustls = { version = "0.23", default-features = false, features = ["std", "ring"] }
wtransport = { version = "0.7", default-features = false, features = ["ring", "quinn"] }
${['sgl-protocol', 'sgl-transport', 'sgl-room']
  .map(name => `${name} = { path = ${quote(room, 'crates', name)} }`)
  .join('\n')}
`,
);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: work,
    windowsHide: true,
    env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

// Materialise the lock for this throwaway package, then stay frozen.
let prepared = run('cargo', ['check', '--offline', '--test', 'chat_e2e']);
if (prepared.status !== 0) {
  prepared = run('cargo', ['check', '--test', 'chat_e2e']);
  if (prepared.status !== 0) throw new Error(prepared.stderr);
}
const tested = run('cargo', [
  'test', '--frozen', '--test', 'chat_e2e', '--', '--nocapture', '--test-threads=1',
], { timeout: 600000 });

// In generation 2 this test sends only i2r records. Reconstruct the room's
// outstanding count independently of the sender's relay receipts. Never persist
// child output: the game server includes real connection identifiers.
const observed = new Map();
const actor = { forwarded:0, written:0, peak:0, closed:0 };
let bound = false, capacity, error;
for (const line of tested.stdout.split(/\r?\n/)) {
  if (line.startsWith('case=')) {
    const report = JSON.parse(line.slice('case='.length));
    if (!cases.includes(report.name) || observed.has(report.name)) error = 'invalid case inventory';
    else observed.set(report.name, report);
  } else if (line.startsWith('capacity=')) {
    if (capacity) error = 'duplicate capacity report';
    capacity = JSON.parse(line.slice('capacity='.length));
  } else if (line.includes('event=write_timeout ')) {
    error = 'game writer timeout';
  } else if (line === 'event=chat_bound generation=2') {
    if (bound) error = 'duplicate generation';
    bound = true;
  } else if (bound) {
    const record = /^event=chat_(forwarded|written) records=(\d+)$/.exec(line);
    if (record) {
      actor[record[1]] += Number(record[2]);
      const pending = actor.forwarded - actor.written;
      actor.peak = Math.max(actor.peak, pending);
      if (pending < 0 || pending > 16 || actor.closed) error = 'invalid room accounting';
    } else if (line === 'event=chat_closed generation=2 cause=LIMIT') {
      actor.closed++;
    }
  }
}

const reports = cases.map(name => observed.get(name) ?? { name, ok:false, skipped:false, notes:[] });
const limit = reports.at(-1);
if (!bound || !capacity || actor.closed !== 1 || actor.peak !== 16 ||
    actor.forwarded - actor.written !== 16 || capacity.peak !== actor.peak ||
    capacity.queued !== actor.forwarded || capacity.written !== actor.written ||
    capacity.intervalMs !== Number(interval) || capacity.pauseAfter !== Number(pauseAfter)) {
  error ??= 'room/receipt mismatch or missing evidence';
}
if (error) {
  limit.ok = false;
  limit.notes = [error];
}
const failed = reports.filter(r => !r.ok || r.skipped !== false);
const evidence = { intervalMs:Number(interval), pauseAfter:Number(pauseAfter), cargo:tested.status, actor, capacity, cases:reports };
writeFileSync(join(work, 'result.json'), JSON.stringify(evidence, null, 2) + '\n');
for (const report of reports) console.log(JSON.stringify(report));
console.log('room=' + JSON.stringify(actor));
if (tested.status !== 0 || failed.length) {
  process.exitCode = 1;
  console.error('Failed:', failed.map(r => r.name).join(', ') || 'Rust test or shutdown');
}
console.log('Evidence: artifacts/b19-chat/' + work.slice(base.length + 1) + '/result.json');
