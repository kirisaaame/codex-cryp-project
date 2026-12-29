import { isBattleIdV4 } from './model.mjs';

// Proposed chat-v1 prologue. Both endpoints order by authoritative seat, never
// by display name, array position, viewer identity, or fluctuating game REV.
export function chatContext(instance, snapshot, { generation, role }) {
  const fail = () => { throw new Error('NOT_ELIGIBLE'); };
  if (snapshot?.scenario !== 'normal' || snapshot.experiment_run_id !== null ||
      snapshot.phase !== 'PlayerPhase' || !Array.isArray(snapshot.players) ||
      snapshot.players.length !== 2 || !Number.isInteger(generation) ||
      generation < 1 || generation > 0xffff_ffff) fail();
  const [a, b] = [...snapshot.players].sort((x, y) => x.seat - y.seat);
  if (a.seat !== 1 || b.seat !== 2 || a.connected !== true || b.connected !== true ||
      a.player_id === b.player_id || !['initiator', 'responder'].includes(role) ||
      snapshot.viewer_player_id !== (role === 'initiator' ? a : b).player_id) fail();
  const { room_id, battle_id } = snapshot;
  if (![instance, room_id, battle_id, a.player_id, b.player_id].every(isBattleIdV4)) fail();
  return new TextEncoder().encode(JSON.stringify([
    'tactics', 1, instance, room_id, battle_id, 1, a.player_id, 2, b.player_id, generation,
  ]));
}
