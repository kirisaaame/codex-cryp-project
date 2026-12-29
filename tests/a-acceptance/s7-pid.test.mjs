import test from 'node:test';
import assert from 'node:assert/strict';
import { auditPid } from './s7-pid.mjs';

const normal = 'B17-0123456789abcdef0123';
const fixed = 'B17-123456789abcdef01234';
function good(alias) {
  const stages = ['spawn', 'startup_cancelled', 'room_spawned', 'unpublished', 'stdin_end',
    'waiting_signal', 'signal_ready', 'sent_interrupt', 'stopped', 'child_exit',
    'supervisor_exit', 'cleanup_done'];
  return {
    alias, scenario: alias === normal ? 'normal' : 'duplicate_request',
    published: false, stopped: true, forced: false, exit: 0, room_exit: 0, elapsed_ms: 3000,
    readiness: { limit_ms: 8000, outcome: 'cancelled', elapsed_ms: 90 },
    room_ms: { signal_ready: 0, interrupted: 1 },
    timeline: stages.map((stage, i) => ({ stage, ms: 100 + i })),
  };
}

test('accept standalone and paired normal/fixed PID cancellation', () => {
  assert.deepEqual(auditPid([normal], good), [{ alias: normal, scenario: 'normal', cleanupMs: 3000 }]);
  assert.deepEqual(auditPid([normal, fixed], good).map(r => r.alias), [normal, fixed]);
});

test('reject missing, reused, unsafe or misassigned aliases before reporting success', () => {
  for (const ids of [[], [normal, normal], ['../x'], [fixed]]) {
    assert.throws(() => auditPid(ids, good));
  }
  assert.throws(() => auditPid([normal], () => good(fixed)));
  assert.throws(() => auditPid([normal, fixed], id => ({ ...good(id), scenario: 'normal' })));
});

for (const [name, mutate] of [
  ['ready-time cancellation', r => { r.timeline[0].stage = 'room_ready'; }],
  ['sent before registered', r => { r.timeline[6].stage = 'sent_interrupt'; r.timeline[7].stage = 'signal_ready'; }],
  ['missing registration', r => { delete r.room_ms.signal_ready; }],
  ['contradictory offsets', r => { r.room_ms.signal_ready = 2; }],
  ['missing stop', r => { r.timeline.splice(8, 1); }],
  ['duplicate signal', r => { r.timeline[5].stage = 'sent_interrupt'; }],
  ['out of order time', r => { r.timeline[6].ms = 0; }],
  ['hidden failure', r => { r.timeline[5].stage = 'stop_timeout'; }],
  ['forced', r => { r.forced = true; }],
  ['published', r => { r.published = true; }],
  ['nonzero room exit', r => { r.room_exit = 3221225786; }],
  ['nonzero supervisor exit', r => { r.exit = 1; }],
  ['over budget', r => { r.elapsed_ms = 3001; }],
  ['extended startup budget', r => { r.readiness.limit_ms++; }],
]) {
  test('reject ' + name, () => {
    const report = good(normal);
    mutate(report);
    assert.throws(() => auditPid([normal], () => report));
  });
}
