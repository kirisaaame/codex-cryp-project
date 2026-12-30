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

// Empty and partial traces are legal. The declared steps must be consistent with the verdict.
const stages = ['command_received', 'decode', 'authorize', 'dedup', 'rule_check', 'state_commit'];
export function validEvidence({ type, command_id, payload }) {
  const snapshot = payload.snapshot;
  if (snapshot) {
    const { players, self_hand } = snapshot;
    const viewer = players.find(p => p.player_id === snapshot.viewer_player_id);
    if (!viewer || viewer.hand_count !== self_hand.length) return false;
    if (!players.some(p => p.player_id === snapshot.host_player_id)) return false;
    if (players.length === 2 && (players[0].seat >= players[1].seat || players[0].player_id === players[1].player_id)) return false;
    if (new Set(self_hand.map(c => c.card_instance_id)).size !== self_hand.length) return false;
    if (type === 'JoinRoomResult' && snapshot.viewer_player_id !== payload.player_id) return false;
    if (payload.original?.committed_revision > snapshot.revision) return false;
  }
  const failureStage = type === 'ProtocolError' ? (payload.stage === 'session' ? 'authorize' : 'decode') : null;
  const lastStage = failureStage ?? (payload.status === 'duplicate' ? 'dedup' : 'state_commit');
  let sequence = -1, stage = -1, entered = false, terminal = false;
  const seen = new Set();
  for (const e of payload.events ?? []) {
    const index = stages.indexOf(e.node);
    if (terminal || index < 0 || index < stage || index > stages.indexOf(lastStage)) return false;
    if (index === stage && (!entered || e.outcome === 'entered')) return false;
    if (e.node === failureStage && !['entered', 'rejected'].includes(e.outcome)) return false;
    if (e.command_id !== command_id || (command_id && e.trace_id !== command_id)
      || e.explanation_key !== e.node + '.' + e.outcome || e.sequence <= sequence || seen.has(e.event_id)) return false;
    if (payload.snapshot && e.room_id && e.room_id !== payload.snapshot.room_id) return false;
    if (e.node === 'state_commit' && payload.status !== 'applied') return false;
    if (e.outcome === 'rejected') {
      if (e.code !== payload.code || (type !== 'ProtocolError' && payload.status !== 'rejected')) return false;
      if (failureStage && e.node !== failureStage) return false;
      terminal = true;
    } else if (e.node === 'dedup' && e.outcome === 'info') {
      if (payload.status !== 'duplicate' || e.code !== 'DUPLICATE_COMMAND') return false;
      terminal = true;
    } else if (e.code !== null || (payload.status === 'duplicate' && e.node === 'dedup' && e.outcome !== 'entered')) {
      return false;
    }
    stage = index;
    entered = e.outcome === 'entered';
    sequence = e.sequence;
    seen.add(e.event_id);
  }
  return true;
}
