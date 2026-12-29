import assert from 'node:assert/strict';
import test from 'node:test';
import { roomShutdown } from './room-shutdown.mjs';
import { verifyFailure } from './s7/check.mjs';

const init = 'event=room_init rooms=0';
const old = 'event=room_shutdown rooms=1 connections=2';
const tail = 'event=room_shutdown rooms=0 connections=0';
const empty = tail + ' bindings=0 cache_entries=0 ai_tasks=0';
const stop = old + ' bindings=2 cache_entries=4 ai_tasks=0';
const clear = 'event=room_reclaimed rooms=0 bindings=0 cache_entries=0 ai_tasks=0';
const duel = { initial: 0, rooms: 1, connections: 2, cache: 4 };
const parse = lines => roomShutdown(lines, duel, 'paired');

test('legacy retains its explicit empty tail without claiming resource recovery', () => {
  for (const lines of [[init, old], [init, old, tail]]) {
    const report = roomShutdown(lines, duel, 'legacy');
    assert.equal(report.reclaimed, null);
    assert.equal(report.legacyTail, lines.length === 3);
    assert.throws(() => parse(lines));
  }
  for (const extra of [[old], [tail, tail], [clear], [stop, clear]]) {
    assert.throws(() => roomShutdown([init, old, ...extra], duel, 'legacy'));
  }
});

test('one full process, interleaved writer events, explicit nonzero to zero', () => {
  const report = parse([init, 'event=instance ...', stop, 'session=1 event=fin seq=8', clear]);
  assert.deepEqual(report.shutdown, { rooms: 1, connections: 2, bindings: 2, cache_entries: 4, ai_tasks: 0 });
  assert.deepEqual(Object.values(report.reclaimed), [0, 0, 0, 0]);
});

for (const [name, lines] of Object.entries({
  noInit: [stop, clear], extraInit: [init, init, stop, clear], lateInit: [stop, init, clear],
  noStop: [init, clear], noReclaim: [init, stop], reversed: [init, clear, stop],
  mixed: [init, old, stop, clear], extraEmptyPair: [init, stop, clear, empty, clear],
  extraEmptyFirst: [init, empty, clear, stop, clear], doubles: [init, stop, clear, stop, clear],
  doubleStop: [init, stop, stop, clear], doubleReclaim: [init, stop, clear, clear],
  wrongOrder: [init, stop.replace('rooms=1 connections=2', 'connections=2 rooms=1'), clear],
  extra: [init, stop + ' rooms=1', clear], unsafe: [init, stop.replace('4', '999999999999999999'), clear],
  noncanonical: [init, stop.replace('4', '04'), clear], wrongBindings: [init, stop.replace('bindings=2', 'bindings=1'), clear],
  wrongConnections: [init, stop.replace('connections=2', 'connections=0'), clear],
  wrongRooms: [init, stop.replace('rooms=1', 'rooms=0'), clear], wrongCache: [init, stop.replace('4', '0'), clear],
  wrongTasks: [init, stop.replace('tasks=0', 'tasks=1'), clear],
})) test('reject ' + name, () => assert.throws(() => parse(lines)));
for (const field of ['rooms', 'bindings', 'cache_entries', 'ai_tasks']) {
  test('reject residual ' + field, () => assert.throws(() => parse([init, stop, clear.replace(field + '=0', field + '=1')])));
}

test('certificate failures require a single empty pair with no other traffic', () => {
  const fingerprint = 'ac'.repeat(32);
  const verify = pair => verifyFailure({ fingerprint, fixture: 'hostname', udpPort: 4500 },
    ['room_pid=1', 'event=room_config', init, 'event=isolation', 'event=room_ready', 'event=instance',
      'event=policy', 'event=ready url=https://localhost:4500/game',
      'session=1 event=incoming port=4500 peer=localhost', 'event=cert_selected sha256=' + fingerprint,
      'session=1 event=error', 'session=1 event=closed', ...pair, 'event=drained elapsed_ms=0 cancelled=0',
      'event=endpoint_idle elapsed_ms=1 timeout=false', 'event=stopped'],
    'WebTransportError', { code: 62, fingerprint }, 'paired');
  assert.equal(verify([empty, clear]).newRooms, 0);
  for (const pair of [[empty], [tail], [clear, empty], [stop, clear], [empty, clear, empty, clear],
    [empty, clear, 'event=room_enqueued'], [empty.replace('entries=0', 'entries=1'), clear]]) {
    assert.throws(() => verify(pair));
  }
});
