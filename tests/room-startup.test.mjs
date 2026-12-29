import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { startup } from '../prototypes/quic-echo/startup.mjs';
import { startRoom } from './s6/room-process.mjs';

const config = 'event=room_config scenario=normal experiment_run=none fixture=none';
const init = 'event=room_init rooms=0';
const bound = 'event=room_ready port=4433 scenario=normal experiment_run=none';
const instance = 'event=instance server_instance_id=' + randomUUID();
const policy = 'event=policy tls=1.3 suite=TLS_AES_256_GCM_SHA384 group=X25519 early_data=0';
const ready = 'event=ready url=https://localhost:4433/game';
const listen = 'event=room_listen port=4433';
const normal = [config, init, bound, instance, policy, ready];
const alive = { exitCode: null, signalCode: null, stdout: { readableEnded: false } };

test('ordinary port is available only after transport ready, once per instance', () => {
  const seen = new Set();
  const gate = startup({ udp: 4433, seen });
  for (const line of normal.slice(0, -1)) assert.equal(gate.observe(line), undefined);
  assert.equal(gate.observe(ready), 4433);
  assert.equal(gate.confirm(alive), instance.split('=').at(-1));
  assert.throws(() => gate.confirm(alive));
  const next = startup({ udp: 4433, seen });
  assert.throws(() => normal.forEach(next.observe));
});

test('dynamic binding must agree with the transport URL', () => {
  const gate = startup({ udp: 0 });
  assert.equal(normal.map(s => gate.observe(s.replace('4433', '53421'))).at(-1), 53421);
  gate.confirm(alive);
  const bad = startup({ udp: 0 });
  assert.throws(() => normal.forEach(s => bad.observe(s.replace('port=4433', 'port=53421'))));
});

test('legacy standalone and previous candidate use their own binding record', () => {
  for (const prefix of [
    [listen], [listen, 'event=room_ready rooms=0'],
    ['event=room_ready scenario=normal experiment_run=none', 'event=room_ready rooms=0', listen],
  ]) {
    const gate = startup({ udp: 4433 });
    assert.equal([...prefix, instance, policy, ready].map(gate.observe).at(-1), 4433);
    gate.confirm(alive);
  }
});

// Exercise the same stdout reader, confirmation and cleanup as the page script.
// No child or real network endpoint is created by these failure tests.
function fake(lines, exit = false) {
  const child = Object.assign(new EventEmitter(), {
    pid: 42, stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null,
  });
  function finish(code) {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.stdout.end(code ? '' : 'event=stopped\n');
    child.emit('close', code);
  }
  child.stdin.on('finish', () => finish(0));
  child.kill = () => finish(0);
  function spawnRoom() {
    setImmediate(() => {
      if (process.platform === 'win32') child.stdout.write('room_pid=42\n');
      for (const line of lines) child.stdout.write(line + '\n');
      if (exit) finish(1);
    });
    return child;
  }
  return { child, spawnRoom };
}

test('original page launcher accepts the current ordinary CLI sequence', async () => {
  const { spawnRoom } = fake(normal);
  const room = await startRoom('.', { spawnRoom });
  const result = await room.stop();
  assert.equal(result.pid, 42);
  assert.deepEqual(result.lines, [...normal, 'event=stopped']);
  assert.equal(result.shutdown.code, 0);
  assert.equal(result.shutdown.tail.at(-1), 'stopped');
  assert.equal(result.shutdown.forced, false);
});

test('shutdown failure keeps exit status and event categories without raw output', async () => {
  const { child, spawnRoom } = fake(normal);
  child.stderr = new PassThrough();
  const room = await startRoom('.', { spawnRoom });
  child.stderr.write('supervisor=stop_timeout\nsupervisor=private\n');
  child.stdout.write('event=chat_transport private\nevent=unknown_private\nevent=forced\n');
  child.exitCode = 7;
  child.stdout.end();
  child.stderr.end();
  child.emit('close', 7);
  await assert.rejects(room.stop(), err => {
    assert.match(err.message, /room shutdown failure/);
    assert.match(err.message, /"code":7/);
    assert.match(err.message, /"forced":true/);
    assert.match(err.message, /"chat_transport","other","forced"/);
    assert.doesNotMatch(err.message, /private|server_instance_id|https:/);
    return true;
  });
});

const change = (index, from, to) => normal.map((s, i) => i === index ? s.replace(from, to) : s);
for (const [name, lines] of Object.entries({
  'no config': normal.slice(1),
  'no init': normal.filter(l => l !== init),
  'no room binding': normal.filter(l => l !== bound),
  'wrong config scenario': change(0, 'normal', 'duplicate_request'),
  'wrong config run': change(0, 'experiment_run=none', 'experiment_run=' + randomUUID()),
  'unexpected fixed room': change(0, 'fixture=none', 'fixture=F-NORMAL'),
  'wrong initial count': change(1, 'rooms=0', 'rooms=1'),
  'wrong bound scenario': change(2, 'normal', 'forged_value'),
  'wrong bound run': change(2, 'none', randomUUID()),
  'wrong port even if both lines agree': normal.map(s => s.replace('4433', '5000')),
  'wrong transport port': change(5, '4433', '5000'),
  'zero bound port': change(2, '4433', '0'),
  'wrong endpoint path': change(5, '/game', '/other'),
  'early instance': [config, init, instance, bound, ready],
  'duplicate init': [config, init, ...normal.slice(1)],
  'duplicate room binding': [config, init, bound, ...normal.slice(2)],
  'duplicate instance': [...normal.slice(0, 4), instance, ready],
  'duplicate transport ready': [...normal, ready],
  'stopped before confirmation': [...normal, 'event=stopped'],
  'mixed binding formats': [config, init, listen, instance, ready],
  'legacy binding then modern config': [listen, config, init, instance, ready],
  'mixed legacy markers': ['event=room_ready rooms=0', ...normal],
  'failed then valid': ['event=startup_error reason=certificate_io', ...normal],
})) {
  test('ordinary page rejects ' + name, async () => {
    const { child, spawnRoom } = fake(lines);
    await assert.rejects(startRoom('.', { spawnRoom }), /启动/);
    assert.notEqual(child.exitCode, null);
  });
}

test('initialization, early exit or absence of transport ready cannot start a game', async () => {
  for (const [lines, exit] of [[normal.slice(0, 2), true], [normal, true], [normal.slice(0, -1), false]]) {
    const { child, spawnRoom } = fake(lines, exit);
    await assert.rejects(startRoom('.', { spawnRoom, timeoutMs: 100 }), exit ? /exit|启动/ : /timeout/);
    assert.notEqual(child.exitCode, null);
  }
});

test('ordinary spawn consumes the original budget and late ready lines cannot confirm', async () => {
  const { child, spawnRoom } = fake(normal);
  await assert.rejects(startRoom('.', { timeoutMs: 10, spawnRoom() {
    const process = spawnRoom();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    return process;
  } }), e => e.code === 'ROOM_READY_TIMEOUT' && e.elapsed_ms >= 10);
  assert.equal(child.exitCode, 0);
});

test('ordinary timeout preserves its own outcome even when cleanup fails', async () => {
  const { child, spawnRoom } = fake([]);
  child.stdin.prependOnceListener('finish', () => {
    child.exitCode = 7;
    child.stdout.end('event=forced\n');
    child.emit('close', 7);
  });
  await assert.rejects(startRoom('.', { spawnRoom, timeoutMs: 20 }),
    e => e.code === 'ROOM_READY_TIMEOUT' && e.cleanupFailed && e.stop_ms >= 0);
  assert.equal(child.exitCode, 7);
});
