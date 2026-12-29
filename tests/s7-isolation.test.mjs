import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { roomGate } from '../server/experiments/gate.mjs';
import { createLauncher, diagnostic } from '../server/experiments/launcher.mjs';
import { safe, verifyFailure } from './s7/check.mjs';

const fingerprint = 'ab'.repeat(32);
const run = { run_id: randomUUID(), fixture: 'untrusted', scenario: 'cert_untrusted', udpPort: 4700, fingerprint };
const before = [
  'room_pid=135',
  'event=room_config scenario=normal experiment_run=none fixture=none',
  'event=room_init rooms=0',
  'event=isolation run_id=' + run.run_id + ' scenario=cert_untrusted fixture=untrusted page_port=4600 udp_port=4700 sha256=' + fingerprint,
  'event=room_ready port=4700 scenario=normal experiment_run=none',
  'event=instance server_instance_id=' + randomUUID(),
  'event=policy tls=1.3 suite=TLS_AES_256_GCM_SHA384 group=X25519 early_data=0',
  'event=ready url=https://localhost:4700/game',
];
const after = [
  'session=1 event=incoming port=4700 peer=127.0.0.1:5000',
  'event=cert_selected sha256=' + fingerprint, 'session=1 event=error', 'session=1 event=closed',
  'event=room_shutdown rooms=0 connections=0', 'event=drained elapsed_ms=0 cancelled=0',
  'event=endpoint_idle elapsed_ms=0 timeout=false', 'event=stopped',
];
const child = { exitCode: null, signalCode: null, stdout: {} };
function publish(lines, seen = new Set()) {
  const gate = roomGate(run, 4600, fingerprint, seen);
  lines.forEach(gate.observe);
  return gate.confirm(child);
}
test('ordinary Hello identity is independent from certificate experiment identity', () => {
  const seen = new Set();
  assert.equal(publish(before, seen).udpPort, 4700);
  assert.throws(() => publish(before, seen));
  for (const [i, line] of before.entries()) {
    assert.throws(() => publish(before.toSpliced(i, 1)));
    assert.throws(() => publish(before.toSpliced(i, 0, line)));
  }
});
for (const [label, index, from, to] of [
  ['page', 3, '4600', '4601'], ['udp', 4, '4700', '4701'], ['leaf', 3, fingerprint, 'aa'.repeat(32)],
  ['run', 3, run.run_id, randomUUID()], ['room', 4, 'none', run.run_id], ['unknown fixture', 1, 'fixture=none', 'fixture=x'],
  ['early data', 6, 'data=0', 'data=1'], ['endpoint', 7, '/game', '/wrong'],
]) {
  test('no publication on mismatched ' + label, () => {
    assert.throws(() => publish(before.with(index, before[index].replace(from, to))));
  });
}

test('game launcher rejects outside configuration before spawn', async () => {
  const launcher = createLauncher();
  for (const key of ['target', 'certs', 'fixture', 'room_id', 'tcpPort', 'udpPort', 'run_id']) {
    await assert.rejects(launcher.start('normal', { [key]: 'external' }), /配置/);
  }
  for (const name of ['__proto__', 'expired', 'future', 'mismatch', 'corrupt']) {
    await assert.rejects(launcher.start(name), /场景/);
  }
  assert.throws(() => diagnostic('arbitrary'));
});

test('missing or ambiguous evidence never certifies a browser failure', () => {
  const verify = (lines, result = 'WebTransportError', code = 20, hash = fingerprint) =>
    verifyFailure(run, [...before, ...lines], result, { code, fingerprint: hash }, 'legacy');
  assert.equal(verify(after).stage, 'handshake_failure');
  for (const [i] of after.entries()) assert.throws(() => verify(after.toSpliced(i, 1)));
  for (const extra of [after[0], after[1], 'session=1 event=accepted', 'event=room_enqueued', 'event=decode']) {
    assert.throws(() => verify(after.toSpliced(2, 0, extra)));
  }
  assert.throws(() => verify(after, 'timeout'));
  assert.throws(() => verify(after, 'WebTransportError', 62));
  assert.throws(() => verify(after, 'WebTransportError', 20, 'fa'.repeat(32)));
});

test('sensitive nested data never enters reports', () => {
  assert.doesNotThrow(() => safe({ conflict: 'COMMAND_ID_CONFLICT' }));
  for (const item of [randomUUID(), 'PRIVATE KEY', 'CLIENT_RANDOM', 'TRAFFIC_SECRET', 'https://localhost',
    { self_hand: [] }, { command_id: 'x' }, { raw: [] }, { seed: 1 }, { payload: {} }, { invite: 1 }]) {
    assert.throws(() => safe({ data: [item] }));
  }
});
