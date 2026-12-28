import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRoomCase, collect } from './real-evidence.mjs';

// Exercise the full private-pipe parser. Two players reuse one EndTurn ID.
function round() {
  const lines = ['event=room_ready rooms=1'];
  const counters = { rooms: 1, bindings: 0, ai_tasks: 0, cache_entries: 0,
    enqueued: 0, dequeued: 0, decided: 0, cleaned: 0 };
  const metrics = stage => lines.push('b15_metrics=' + JSON.stringify({ stage, ...counters }));
  const trace = (connection, event, props = {}) => lines.push('b15_trace=' +
    JSON.stringify({ connection, event, ...props, payload: 'private' }));
  function request(connection, command, action, reply, fields) {
    const ref = { command, attempt: 1, room: 'R1' };
    trace(connection, 'writing', { ...ref, action });
    trace(connection, 'sent', ref);
    trace(connection, 'HandlerCalled', ref);
    const ids = ' connection_id=private-' + connection + ' command_id=private-' + command;
    lines.push('event=room_enqueued' + ids, 'event=room_dequeued' + ids);
    counters.enqueued++;
    counters.dequeued++;
    if (action === 'EndTurn') {
      lines.push('event=room_decided room_id=private-room player_id=private-player-' +
        connection + ' command_id=private-' + command + ' status=Applied code=None');
      counters.decided++;
      counters.cache_entries++;
    }
    if (action === 'LeaveRoom' && connection === 'C2') {
      lines.push('event=room_cleaned room_id=private-room cause=emptied bindings=0');
      counters.cleaned++;
    }
    trace(connection, reply, { ...ref, ...fields, status: 'applied' });
  }
  metrics('initial');
  for (const c of ['C1', 'C2']) trace(c, 'HelloAck', { seq: 1 });
  request('C1', 'Q1', 'JoinRoom', 'JoinRoomResult', { seq: 2 });
  request('C2', 'Q2', 'JoinRoom', 'JoinRoomResult', { seq: 2 });
  trace('C1', 'StateUpdate', { seq: 3, reason: 'joined' });
  request('C1', 'Q3', 'EndTurn', 'CommandResult', { seq: 4, revision: 6, round: 1 });
  trace('C2', 'StateUpdate', { seq: 3, reason: 'turn_ended' });
  request('C2', 'Q3', 'EndTurn', 'CommandResult', { seq: 4, revision: 7, round: 2 });
  trace('C1', 'StateUpdate', { seq: 5, reason: 'round_advanced' });
  counters.bindings = 2;
  metrics('active');
  request('C1', 'Q4', 'LeaveRoom', 'LeaveRoomResult', { seq: 6 });
  trace('C1', 'FIN', { seq: 6 });
  trace('C2', 'StateUpdate', { seq: 5, reason: 'aborted' });
  request('C2', 'Q5', 'LeaveRoom', 'LeaveRoomResult', { seq: 6 });
  trace('C2', 'Disconnected');
  trace('C2', 'FIN', { seq: 6 });
  trace('C1', 'Disconnected');
  Object.assign(counters, { rooms: 0, bindings: 0, cache_entries: 0 });
  metrics('final');
  lines.push('b15_stopped=rebound');
  return lines.join('\n');
}

test('room_init is in-process initialization evidence, never enough for a complete case', () => {
  const current = round().replace('event=room_ready rooms=1', 'event=room_init rooms=1');
  assert.ok(checkRoomCase('S5-04', collect(current)));
  assert.equal(checkRoomCase('S5-04', collect('event=room_init rooms=1')), false);
  assert.equal(collect('event=room_config scenario=normal experiment_run=none fixture=none').ready, false);
});

test('RoomService log correlates same-ID decisions without exporting raw identifiers or payloads', () => {
  const data = collect(round());
  assert.ok(checkRoomCase('S5-04', data));
  assert.doesNotMatch(JSON.stringify(data), /private|payload|player_id|command_id|connection_id/);
  const decisions = data.observations.filter(r => r.event === 'Decided');
  assert.deepEqual(decisions.map(r => [r.connection, r.command]), [['C1', 'Q3'], ['C2', 'Q3']]);
  assert.throws(() => collect(round().replace('room_dequeued connection_id=private-C1',
    'room_dequeued connection_id=private-C2')), /unmatched dequeue/);
});

test('incomplete observations, crossed decisions and unreleased resources never pass', () => {
  for (const name of ['Enqueued', 'Dequeued', 'Decided', 'Cleaned', 'StateUpdate', 'FIN', 'Disconnected']) {
    const data = collect(round());
    const rows = data.observations;
    rows.splice(rows.findIndex(r => r.event === name), 1);
    rows.forEach((r, i) => { r.order = i + 1; });
    assert.equal(checkRoomCase('S5-04', data), false, name);
  }
  for (const mutate of [
    d => { d.observations.find(r => r.event === 'Decided').connection = 'C2'; },
    d => { d.metrics.final.cache_entries = 1; },
    d => { d.rebound = false; },
    d => { d.ready = false; },
  ]) {
    const data = collect(round());
    mutate(data);
    assert.equal(checkRoomCase('S5-04', data), false);
  }
});
