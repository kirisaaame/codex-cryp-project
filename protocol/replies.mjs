// This contract is transport independent. Validate the envelope against its schema first.
export const REPLY_TYPE = Object.freeze({
  Hello: 'HelloAck', JoinRoom: 'JoinRoomResult', SyncState: 'StateUpdate', LeaveRoom: 'LeaveRoomResult',
  SetReady: 'CommandResult', StartBattle: 'CommandResult', PlayCard: 'CommandResult',
  EndTurn: 'CommandResult', RestartBattle: 'CommandResult',
  QuickStart: 'ControlResult', CertificateProbe: 'CertificateResult',
});

export function isReplyTo(request, reply) {
  if (!request || request.command_id !== reply.command_id) return false;
  if (reply.type === 'ProtocolError') return true; // Structure/session errors also apply to Web controls.
  if (request.type === 'CertificateProbe') {
    if (reply.type === 'ControlResult') return reply.payload.status === 'rejected';
    return reply.type === 'CertificateResult' && reply.payload.case === request.case;
  }
  return REPLY_TYPE[request.type] === reply.type;
}

// The Web quick-start helper runs three v1 commands with server-generated IDs.
// Only their own ordered replies are allowed before the outer ControlResult.
export function quickStartReplies(scenario) {
  const ids = new Set();
  let room, viewer, done = false;
  return ({ type, command_id, payload: { status, snapshot } }) => {
    if (done || ids.has(command_id)) return false;
    if (!ids.size) {
      if (type !== 'JoinRoomResult') return false;
      if (status === 'rejected') {
        done = true;
        return true;
      }
      room = snapshot.room_id;
      viewer = snapshot.viewer_player_id;
    } else if (type !== 'CommandResult') return false;
    const phase = ids.size === 2 ? 'PlayerPhase' : 'Waiting';
    if (status !== 'applied' || snapshot.scenario !== scenario || snapshot.phase !== phase
      || snapshot.room_id !== room || snapshot.viewer_player_id !== viewer) return false;
    ids.add(command_id);
    done = ids.size === 3;
    return true;
  };
}

// Empty or partial event lists are legal. Never infer a passed step from the final status.
export function validEvidence({ type, command_id, payload }) {
  if (type === 'JoinRoomResult' && payload.snapshot && payload.snapshot.viewer_player_id !== payload.player_id) return false;
  let last = -1;
  const seen = new Set();
  for (const e of payload.events ?? []) {
    if (e.command_id !== command_id || (command_id && e.trace_id !== command_id)
      || e.explanation_key !== e.node + '.' + e.outcome || e.sequence <= last || seen.has(e.event_id)) return false;
    if (e.node === 'state_commit' && payload.status !== 'applied') return false;
    if (e.outcome === 'rejected' && (e.code !== payload.code || (type !== 'ProtocolError' && payload.status !== 'rejected'))) return false;
    last = e.sequence;
    seen.add(e.event_id);
  }
  return true;
}
