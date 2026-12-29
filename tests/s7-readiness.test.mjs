import assert from 'node:assert/strict';
import test from 'node:test';
import { readiness, limitMs } from '../server/experiments/readiness.mjs';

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
