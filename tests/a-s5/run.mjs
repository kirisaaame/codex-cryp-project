// A's isolated QUIC checks. Reuse the checked-in B client and link the requested C checkout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [checkout, filter] = process.argv.slice(2);
if (!checkout || process.argv.length > 4 || (filter && !/^(?:S5-(?:0[5-9]|1[0-6])|S7-05|CHAT-CLOSE|CHAT-STREAM|CHAT-PRESSURE)$/.test(filter))) {
  throw new Error('Usage: node tests/a-s5/run.mjs <room-checkout> [S5-05..S5-16 | S7-05 | CHAT-CLOSE | CHAT-STREAM | CHAT-PRESSURE]');
}
const room = resolve(checkout);
const certs = join(room, 'local-data/certs/quic');
assert.ok(existsSync(join(room, 'crates/sgl-room/Cargo.toml')), 'RoomService is required');
assert.ok(existsSync(join(certs, 'ca.pem')), 'Run npm run quic:certs in the room checkout');
const base = join(root, 'artifacts/a-s5');
mkdirSync(base, { recursive: true });
const work = mkdtempSync(join(base, 'run-'));
const path = (...args) => JSON.stringify(join(...args));
const env = {
  ...process.env,
  CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || join(base, 'target'),
  A_S5_FIXTURES: join(root, 'tests/fixtures'), A_S5_CERTS: certs,
};
copyFileSync(join(room, 'Cargo.lock'), join(work, 'Cargo.lock'));
writeFileSync(join(work, 'Cargo.toml'), `[workspace]
[package]
name = "a-s5"
version = "0.1.0"
edition = "2024"
publish = false
[lib]
name = "s5_client"
path = ${path(root, 'tests/s5/client.rs')}
[[test]]
name = "rooms"
path = ${path(root, 'tests/a-s5/rooms.rs')}
[features]
chat-actor = []
chat-pressure = []
[dependencies]
anyhow = "1"
serde_json = "1"
tokio = { version = "1", features = ["macros", "rt", "sync", "time"] }
rustls = { version = "0.23", default-features = false, features = ["std", "ring"] }
wtransport = { version = "0.7", default-features = false, features = ["ring", "quinn"] }
${['sgl-protocol', 'sgl-transport', 'sgl-room'].map(name =>
  `${name} = { path = ${path(room, 'crates', name)} }`).join('\n')}
`);

const chatActor = filter === 'CHAT-CLOSE' || filter === 'CHAT-STREAM';
const feature = chatActor ? 'chat-actor' : filter === 'CHAT-PRESSURE' ? 'chat-pressure' : null;
function cargo(command, ...rest) {
  const args = [command, ...(feature ? ['--features', feature] : []), ...rest];
  const r = spawnSync('cargo', args, { cwd: work, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}
cargo('check', '--offline', '--test', 'rooms');
cargo('clippy', '--frozen', '--test', 'rooms', '--', '-D', 'warnings');
const build = cargo('test', '--frozen', '--test', 'rooms', '--no-run', '--message-format=json');
const binary = build.trim().split('\n').map(line => JSON.parse(line))
  .find(obj => obj.target?.name === 'rooms' && obj.executable)?.executable;
assert.ok(binary);
const cases = ['s5_05_resend', 's5_06_lost', 's5_06_fixed_disconnect', 's5_06_live_disconnect',
  's5_07_reject', 's5_08_card', 's5_08_victory', 's5_08_turn',
  'lifecycle::s5_09_lobby', 'lifecycle::s5_09_generation_limit', 'lifecycle::s5_09_generation_limit_loss',
  'lifecycle::s5_09_guest_restart_max',
  'lifecycle::s5_09_early_restart_control', 'lifecycle::s5_09_early_restart_max',
  'lifecycle::s5_10_late_join', 'lifecycle::s5_11_isolation',
  'lifecycle::s5_12_restart', 'lifecycle::s5_13_budget', 'pressure::s5_14_room_queue',
  'pressure::s5_14_output', 'wire::s5_14_rate', 'lifecycle::s5_15_win', 'lifecycle::s5_15_loss',
  'wire::s5_16_ai', 'wire::resume::s7_05_ticket'];
if (chatActor) cases.push(
  'chat_actor::chat_close_current', 'chat_actor::chat_close_full', 'chat_actor::chat_close_old_input',
  'chat_actor::chat_stream_old_handshake', 'chat_actor::chat_stream_old_close_current_generation',
  'chat_actor::chat_stream_current_cancel', 'chat_actor::chat_stream_old_cancel_pending', 'chat_actor::chat_stream_old_cancel_bound',
);
if (filter === 'CHAT-PRESSURE') cases.push(
  'chat_pressure::chat_pressure_limit', 'chat_pressure::chat_pressure_play',
  'chat_pressure::chat_pressure_play_spaced', 'chat_pressure::chat_pressure_extra_read',
  'chat_pressure::chat_pressure_extra_read_spaced',
);
function revision(cwd) {
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' });
  return git.status === 0 ? git.stdout.trim() : null;
}
// Each run has one direction and generation. Rust checks every receipt on the
// wire. Compare those observations with the room's independent counters.
function checkPressure(output, notes) {
  const receipts = { queued: [], written: [] };
  for (const [, status, seq] of output.matchAll(/a_relay=(queued|written) (\d+)\r?$/gm)) {
    receipts[status].push(Number(seq));
  }
  const { queued, written } = receipts;
  const room = { forwarded: 0, written: 0 };
  for (const [, event, records] of output.matchAll(/event=chat_(forwarded|written) records=(\d+)\r?$/gm)) {
    room[event] += Number(records);
  }
  const overflow = Number(/\boverflow=(\d+)\b/.exec(output)?.[1]);
  const contiguous = seqs => seqs.every((seq, i) => seq === i + 1);
  const pending = queued.slice(written.length);
  notes.push(`queued=${queued.length} written=${written.length} pending=${pending.length}`,
    `room_forwarded=${room.forwarded} room_written=${room.written}`);
  if (pending.length) notes.push(`pending_range=${pending[0]}..${pending.at(-1)}`);
  return contiguous(queued) && contiguous(written) && written.length > 0 &&
    queued.length === room.forwarded && written.length === room.written &&
    pending.length === 16 && overflow === queued.length + 1;
}

const reports = [];
const versions = { checkout: revision(root), room: revision(room) };
const inventory = cargoTests(binary);
function cargoTests(executable) {
  const list = spawnSync(executable, ['--list', '--format=terse'], { cwd: work, env, encoding: 'utf8' });
  assert.equal(list.status, 0, 'Cannot list Rust tests');
  return list.stdout.split(/\r?\n/).filter(line => line.endsWith(': test')).map(line => line.slice(0, -6));
}
assert.deepEqual(inventory.sort(), [...cases].sort(), 'Runner and Rust test list differ');
for (const name of cases.filter(n => !filter ? !n.includes('::s7_') : n.split('::').at(-1).startsWith(filter.toLowerCase().replace('-', '_')))) {
  // Retain raw IDs only in memory for correlating the observed room dequeue order.
  const r = spawnSync(binary, ['--exact', name, '--nocapture', '--test-threads=1'], {
    cwd: work, env, encoding: 'utf8', timeout: 45000, maxBuffer: 4 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  const dequeued = [...r.stdout.matchAll(/event=room_dequeued .*?command_id=([a-f0-9-]+)/g)].map(m => m[1]);
  const enqueued = [...r.stdout.matchAll(/event=room_enqueued connection_id=[a-f0-9-]+ command_id=([a-f0-9-]+)/g)].map(m => m[1]);
  const pairs = [...r.stdout.matchAll(/a_pair=([a-f0-9-]+),([a-f0-9-]+)/g)];
  const ordered = pairs.every(([, first, second]) => {
    const i = dequeued.indexOf(first);
    return i >= 0 && dequeued[i + 1] === second;
  });
  const notes = [...r.stdout.matchAll(/a_result=([^\r\n]+)/g)].map(m => m[1]);
  if (chatActor) {
    for (const result of ['full', 'deferred']) {
      const marker = 'event=chat_close_submitted result=' + result;
      notes.push('close_queue_' + result + '=' + (r.stdout.split(marker).length - 1));
    }
  }
  const counts = notes.map(line => /^dequeued=(\d+) decided=(\d+) closed=\d+ cleaned=\d+$/.exec(line)).filter(Boolean);
  const race = name.startsWith('s5_08');
  // RoomService counts Web controls but only logs individual dequeues for game frames.
  const web = name.endsWith('16_ai') ? 1 : 0;
  const complete = counts.length === (race || name.endsWith('12_restart') ? 2 : 1)
    && counts.reduce((n, m) => n + Number(m[1]), 0) === dequeued.length + web
    && counts.reduce((n, m) => n + Number(m[2]), 0) === [...r.stdout.matchAll(/event=room_decided /g)].length;
  const policy = !name.includes('::s7_') ||
    (/event=policy [^\r\n]+ early_data=0\r?$/m.test(r.stdout) &&
     [...r.stdout.matchAll(/event=stream early=false /g)].length === 2 &&
     !r.stdout.includes('event=stream early=true') && notes.includes('offers=1 early_limit=0 hello_ack=2 joins=2'));
  const pressure = filter !== 'CHAT-PRESSURE' || checkPressure(r.stdout, notes);
  const ok = policy && pressure && r.status === 0 && r.stdout.includes('test result: ok. 1 passed')
    && (r.stdout.match(/event=room_enqueued result=full /g) ?? []).length === (name.endsWith('14_room_queue') ? 1 : 0)
    && ordered && JSON.stringify(dequeued) === JSON.stringify(enqueued.slice(web))
    && (!web || (enqueued.length > 0 && notes.some(line => line.includes('AI_pushes='))))
    && complete && pairs.length === (race ? 2 : 0);
  const report = { name, ok, dequeued: dequeued.length + web, pairs: pairs.length, ordered, complete, notes };
  reports.push(report);
  console.log(JSON.stringify(report));
  if (!ok) {
    process.exitCode = 1;
    console.error((r.stderr || 'Incomplete observations').replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '<id>').slice(0, 520));
  }
}
writeFileSync(join(work, 'result.json'), JSON.stringify({ versions, reports }, null, 2) + '\n');
console.log('Evidence:', work);
