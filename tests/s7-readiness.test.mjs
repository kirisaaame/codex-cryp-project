import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { readiness, limitMs } from '../server/experiments/readiness.mjs';

test('Windows supervisor preserves high-bit room status separately from its own exit',
  { skip: process.platform !== 'win32' }, () => {
    // Simulate a room which already exited. No console signal or real room
    // required. The Python supervisor and its Windows process exit are real.
    const probe = `
import io, runpy, subprocess, sys
from unittest.mock import MagicMock
room = MagicMock()
room.pid = 1
room.stdout = io.BytesIO()
room.stderr = io.BytesIO(b"unrecognized diagnostic\\n")
room.wait.return_value = room.poll.return_value = int(sys.argv[1])
room.__enter__.return_value = room
subprocess.Popen = lambda *a, **kw: room
runpy.run_path("tests/s6/ctrl_c.py")
`;
    for (const status of [0, 1, 0xc000013a, 0xffffffff]) {
      const result = spawnSync('python', ['-I', '-S', '-u', '-c', probe, String(status)], {
        windowsHide: true, encoding: 'utf8', timeout: 8000,
        env: { ...process.env, SGL_QUIC_ISOLATION: 'test' },
      });
      assert.ifError(result.error);
      assert.notEqual(result.status, null);
      assert.equal(result.status >>> 0, status);
      assert.ok(result.stderr.includes('supervisor=room_exit ' + status + '\n') ||
        result.stderr.includes('supervisor=room_exit ' + status + '\r\n'));
      assert.doesNotMatch(result.stderr, /OverflowError|unrecognized diagnostic/);
    }
  });

test('partial progress never renews the ready budget, even if stdout beats the timer', async () => {
  let now = 0;
  const marks = [];
  const gate = readiness(stage => marks.push(stage), () => now);
  now = 7900;
  gate.progress('room_spawned');
  now = 8000;
  gate.progress('room_config');
  gate.progress('ready');
  gate.fail(new Error('late exit'));
  await assert.rejects(gate.promise, /启动超时/);
  assert.deepEqual(marks, ['room_spawned', 'ready_timeout']);
  assert.deepEqual(gate.report, { limit_ms: 8000, elapsed_ms: 8000, last: 'room_spawned', outcome: 'timeout' });
});

test('a silent process times out independently of new lines', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const gate = readiness(() => {}, () => now);
  now = limitMs;
  t.mock.timers.tick(limitMs);
  await assert.rejects(gate.promise, /启动超时/);
  assert.equal(gate.report.last, 'spawn');
});

test('ready still needs to pass the next event loop turn before the deadline', async () => {
  let now = 0;
  const gate = readiness(() => {}, () => now);
  gate.progress('ready');
  now = limitMs + 1;
  await assert.rejects(gate.promise, /启动超时/);
});

test('cancellation, failure and ready stay distinct from timeout', async () => {
  for (const outcome of ['cancelled', 'failed', 'ready']) {
    const gate = readiness(() => {}, () => 0);
    gate.progress('ready');
    if (outcome === 'cancelled') gate.cancel();
    if (outcome === 'failed') gate.fail(new Error('gate mismatch'));
    if (outcome === 'failed') await assert.rejects(gate.promise, /gate mismatch/);
    else await gate.promise;
    gate.cancel();
    assert.equal(gate.report.outcome, outcome);
  }
});
