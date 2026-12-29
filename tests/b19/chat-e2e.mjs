// B-19 chat end-to-end driver: builds a throwaway crate around
// tests/b19/chat-e2e.rs, links the room/protocol/transport crates from this
// checkout, runs the real WebTransport chat flow and writes the evidence.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const room = resolve(process.env.B19_ROOM || root);
const certs = resolve(
  process.env.B19_CERTS || join(root, '..', 'codex-cryp-project', 'local-data', 'certs', 'quic'),
);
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

const base = join(root, 'artifacts', 'b19-chat');
mkdirSync(base, { recursive: true });
const work = mkdtempSync(join(base, 'run-'));
const quote = (...args) => JSON.stringify(join(...args));
const env = {
  ...process.env,
  CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || join(base, 'target'),
  B19_CERTS: certs,
};

copyFileSync(join(room, 'Cargo.lock'), join(work, 'Cargo.lock'));
writeFileSync(
  join(work, 'Cargo.toml'),
  `[workspace]
[package]
name = "b19-chat"
version = "0.1.0"
edition = "2021"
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

const observed = new Map();
for (const line of tested.stdout.split(/\r?\n/)) {
  if (!line.startsWith('case=')) continue;
  const report = JSON.parse(line.slice('case='.length));
  observed.set(report.name, report);
}

const reports = cases.map(name => {
  const report = observed.get(name);
  if (!report) {
    return { name, ok: false, skipped: false, notes: ['用例未执行：测试在此之前失败'] };
  }
  return {
    name,
    ok: report.ok === true,
    skipped: report.skipped === true,
    notes: report.notes ?? [],
  };
});

function revision(cwd) {
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' });
  return git.status === 0 ? git.stdout.trim() : null;
}

const evidence = {
  checkout: revision(root),
  room,
  room_revision: revision(room),
  certs,
  cargo: tested.status,
  work,
  cases: reports,
};
writeFileSync(join(work, 'result.json'), `${JSON.stringify(evidence, null, 2)}\n`);
for (const report of reports) console.log(JSON.stringify(report));

const failed = reports.filter(report => !report.ok && !report.skipped);
if (tested.status !== 0 || failed.length > 0) {
  process.exitCode = 1;
  const detail = (tested.stderr || '').trim() || [...observed.keys()].join(',');
  console.error(
    `failed: ${failed.map(report => report.name).join(', ') || 'cargo'} (exit ${tested.status})\n` +
      detail.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '<id>').slice(0, 4000),
  );
}
console.log('Evidence:', work);
