import assert from 'node:assert/strict';
import test from 'node:test';
import { checkShutdown } from './shutdown-check.mjs';

const snapshot = { viewer_player_id: 'p1', revision: 1, self_hand: ['card'] };
const frames = [
  { type: 'HelloAck', message_seq: 1, server_instance_id: 's' },
  { type: 'JoinRoomResult', message_seq: 2, server_instance_id: 's',
    payload: { status: 'applied', player_id: 'p1', snapshot } },
  { type: 'RoomClosed', message_seq: 3, server_instance_id: 's', command_id: null,
    payload: { reason: 'server_shutdown', snapshot: structuredClone(snapshot) } },
  { type: 'disconnected' },
];

test('shutdown accepts the last personal view and emits only a summary', () => {
  assert.deepEqual(checkShutdown(frames), { events: frames.map(f => f.type), seq: 3, revision: 1 });
});

for (const [label, change] of Object.entries({
  missing: f => f.splice(2, 1),
  duplicate: f => f.splice(2, 0, f[2]),
  late: f => f.push(f.splice(2, 1)[0]),
  numbered: f => { f[2].command_id = 'id'; },
  gap: f => { f[2].message_seq++; },
  instance: f => { f[2].server_instance_id = 'other'; },
  reason: f => { f[2].payload.reason = 'expired'; },
  viewer: f => { f[2].payload.snapshot.viewer_player_id = 'p2'; },
  hand: f => { f[2].payload.snapshot.self_hand = []; },
})) {
  test('shutdown rejects ' + label, () => {
    const copy = structuredClone(frames);
    change(copy);
    assert.throws(() => checkShutdown(copy), /Expected|mismatch/);
  });
}
