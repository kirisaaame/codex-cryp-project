// Executed in Firefox. Retain raw messages only inside the page.
export function checkShutdown(frames = window.shutdownFrames) {
  const [hello, join, notice, close] = frames;
  const canonical = value => JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  if (frames.length !== 4 || hello?.type !== 'HelloAck'
      || join?.type !== 'JoinRoomResult' || join.payload.status !== 'applied'
      || notice?.type !== 'RoomClosed' || notice.payload.reason !== 'server_shutdown'
      || notice.command_id !== null || close?.type !== 'disconnected') {
    throw new Error('Expected a single unsolicited RoomClosed(server_shutdown) before disconnect');
  }
  if (![hello, join, notice].every((m, i) => m.message_seq === i + 1
      && m.server_instance_id === hello.server_instance_id)) {
    throw new Error('Sequence or instance mismatch');
  }
  const snapshot = join.payload.snapshot;
  if (!snapshot || !join.payload.player_id || snapshot.viewer_player_id !== join.payload.player_id
      || canonical(snapshot) !== canonical(notice.payload.snapshot)) {
    throw new Error('Shutdown snapshot mismatch');
  }
  return { events: ['HelloAck', 'JoinRoomResult', 'RoomClosed', 'disconnected'],
    seq: notice.message_seq, revision: snapshot.revision };
}
