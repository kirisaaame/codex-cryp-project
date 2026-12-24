import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { harness } from './harness.mjs';

const { startRust, log, until } = harness('B03');
const records = [];
async function runClients() {
  const file = process.platform === 'win32' ? 'dual-check.exe' : 'dual-check';
  const binary = resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug', 'examples', file);
  const child = spawn(binary, [], { timeout: 20000, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  async function collect() {
    for await (const line of createInterface({ input: child.stdout })) {
      const record = JSON.parse(line);
      records.push(record);
      log('client', record);
    }
  }
  try {
    const [[code, signal]] = await Promise.all([once(child, 'close'), collect()]);
    assert.equal(code, 0, 'dual-check failed: ' + (signal ?? code));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

const server = await startRust('frames');
try {
  await runClients();
  await until(() => server.lines.filter(line => line.includes('event=closed')).length === 4, 'four sessions closed');
} finally {
  await server.stop();
}

const hellos = records.filter(r => r.event === 'hello');
assert.deepEqual(hellos.map(r => r.client).sort(), ['A', 'B', 'fast', 'slow']);
assert.equal(new Set(hellos.map(r => r.connection_id)).size, 4);
assert.equal(new Set(hellos.map(r => r.server_instance_id)).size, 1);
const attempts = records.filter(r => ['hello', 'sent'].includes(r.event));
assert.equal(new Set(attempts.map(r => r.attempt_id)).size, attempts.length);
const commands = client => records.filter(r => r.client === client && r.event === 'sent');
assert.equal(commands('A')[0].command_id, commands('B')[0].command_id);
assert.deepEqual(records.filter(r => r.event === 'fin').map(r => r.client), ['A', 'B', 'fast']);
assert.equal(commands('B').at(-1).phase, 'after_fin');
assert.deepEqual(commands('fast').map(r => r.phase), ['during_block', 'after_block']);
const replay = records.filter(r => r.event === 'sent' && r.phase === 'replay');
assert.deepEqual(replay.map(r => r.client), ['A', 'B', 'A', 'B', 'A', 'B', 'A', 'B']);
assert.deepEqual(replay.slice(0, 4).map(r => r.command_id), replay.slice(4).map(r => r.command_id));
const handled = r => `event=handled connection_id=${r.connection_id} command_id=${r.command_id}`;
const replayLines = replay.map(handled);
assert.deepEqual(server.lines.filter(line => replayLines.includes(line)), replayLines);

for (const hello of hellos) {
  const { client, connection_id } = hello;
  const stream = server.lines.filter(line => line.endsWith('event=stream early=false connection_id=' + connection_id));
  assert.equal(stream.length, 1);
  const session = stream[0].split(' ')[0];
  const lines = server.lines.filter(line => line.startsWith(session + ' '));
  assert.ok(lines.some(line => line.includes('event=accepted alpn=h3 ')));
  const delivered = server.lines.filter(line => line.startsWith('event=handled connection_id=' + connection_id + ' '));
  assert.deepEqual(delivered.map(line => line.split('command_id=')[1]), commands(client).map(r => r.command_id));
  assert.equal(server.lines.filter(line => line === 'event=disconnected connection_id=' + connection_id).length, 1);
  const replies = records.filter(r => r.client === client && r.event === 'reply');
  const received = [hello, ...replies];
  for (const [i, r] of received.entries()) {
    assert.equal(r.connection_id, connection_id);
    assert.equal(r.message_seq, i + 1);
    assert.ok(lines.includes(`${session} event=queued seq=${i + 1} code=${r.code} fatal=false id=${r.command_id}`));
  }
  const blocked = client === 'slow';
  assert.equal(lines.some(line => line.includes('event=write_timeout ')), blocked);
  if (blocked) {
    assert.equal(commands(client).length, 24);
    assert.equal(replies.length, 0);
    // The fast peer must make progress between the stalled write and its timeout.
    const end = server.lines.findIndex(line => line.startsWith(session + ' event=write_timeout '));
    const seq = server.lines[end].split('seq=')[1];
    const start = server.lines.findIndex(line => line.startsWith(`${session} event=queued seq=${seq} `));
    const fast = handled(commands('fast')[0]);
    assert.ok(start >= 0 && start < server.lines.indexOf(fast) && server.lines.indexOf(fast) < end);
    assert.ok(server.lines.lastIndexOf(fast) > end);
  } else {
    const key = r => [r.attempt_id, r.command_id, r.connection_id];
    assert.deepEqual(replies.map(key), commands(client).map(key));
    assert.ok(!lines.includes(session + ' event=error'));
  }
  log('evidence', { client, session, connection_id, handled: delivered.length, received: received.length, blocked });
}
log('evidence', { result: 'passed', handler: 'NoRooms', attempts: attempts.length });
