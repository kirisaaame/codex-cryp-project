// References are one-based line numbers in events.jsonl. Numeric session
// numbers are process-local. Command IDs may recur even within a connection.
export function traceIndex(run_id, { room = false } = {}) {
  const instances = new Map(), sessions = new Map(), streams = new Map();
  const pending = new Map(), gaps = new Set();
  let lines = 0, running, closed, failed, aborted, lastTime = -1;

  function add(row) {
    const n = ++lines;
    if (row.run_id !== run_id) throw new Error('Invalid evidence run');
    if (!room) {
      if (row.elapsed_us < lastTime) throw new Error('Invalid evidence order');
      lastTime = row.elapsed_us;
    }
    if (row.event === 'running') running = row;
    if (row.event === 'closed') closed = row;
    if (row.event === 'failed') failed = true;
    if (row.event === 'aborted') aborted = true;
    if (row.event !== 'rust') return;
    const { pid, observation: event, session, connection_id, command_id } = row;
    const write = row.write_seq ?? row.message_seq;
    const scope = pid + '/' + instances.get(pid) + '/';
    const key = scope + session;
    const stream = scope + connection_id;
    if (!pending.has(pid)) pending.set(pid, new Set());
    const handshakes = pending.get(pid);
    switch (event) {
      case 'instance': instances.set(pid, row.server_instance_id); return;
      case 'startup_error': failed = true; return;
      case 'unrecognized': gaps.add('unrecognized_event'); return;
      case 'incoming': {
        if (sessions.has(key)) { gaps.add('duplicate_session'); return; }
        const c = { pid, session, server_instance_id: instances.get(pid), port: row.port, incoming: n, requests: [] };
        sessions.set(key, { c, waiting: new Map(), replies: new Map(), game: 0 });
        handshakes.add(c);
        return;
      }
      case 'server_hello': {
        // The rustls diagnostic has no ID. Never guess from nearest timestamps.
        const [c] = handshakes;
        if (handshakes.size === 1 && !c.server_hello && !c.ambiguous) c.server_hello = n;
        else {
          gaps.add('ambiguous_server_hello');
          for (const item of handshakes) { item.ambiguous = true; delete item.server_hello; }
        }
        return;
      }
    }
    if (!session && !connection_id) return;
    const slot = session ? sessions.get(key) : streams.get(stream);
    if (!slot || slot.c.closed) { gaps.add('unmatched_event'); return; }
    const { c, waiting, replies } = slot;
    if (['accepted', 'rejected', 'error', 'timeout', 'closed'].includes(event)) handshakes.delete(c);
    switch (event) {
      case 'stream':
        if (streams.has(stream) || c.connection_id) { gaps.add('duplicate_stream'); return; }
        c.connection_id = connection_id;
        streams.set(stream, slot);
        c.stream = n;
        break;
      case 'decode': {
        const request = { command_id, decode: n, result: row.result };
        c.requests.push(request);
        if (waiting.has(command_id)) {
          gaps.add('ambiguous_request');
          waiting.set(command_id, null);
        } else waiting.set(command_id, request);
        break;
      }
      case 'handled': {
        const request = waiting.get(command_id);
        if (request) request.handled = n;
        else gaps.add('unmatched_handler');
        break;
      }
      case 'queued': {
        if (write !== replies.size + 1 || c.fin) gaps.add('message_sequence');
        const push = command_id === null && ['StateUpdate', 'RoomClosed'].includes(row.code);
        const request = push ? { command_id: null } : waiting.get(command_id);
        if (!request || replies.has(write)) { gaps.add('unmatched_reply'); break; }
        if (push) (c.pushes ??= []).push(request);
        else waiting.delete(command_id);
        const control = ['ControlResult', 'CertificateResult'].includes(row.code);
        if (row.write_seq !== undefined) request.write_seq = write;
        Object.assign(request, { queued: n, message_seq: control ? null : ++slot.game, code: row.code });
        replies.set(write, request);
        break;
      }
      case 'written':
      case 'write_timeout': {
        const request = replies.get(write);
        if (request && write === replies.size && !c.fin && !request.written && !request.write_timeout) request[event] = n;
        else gaps.add('unmatched_write');
        break;
      }
      case 'fin':
        if (c.fin || write !== replies.size || (write && !replies.get(write)?.written)) gaps.add('fin_sequence');
        c.fin = n;
        break;
      case 'disconnected': {
        // The legacy NoRooms handler and the transport emit distinct callbacks.
        if (room && !session) gaps.add('unexpected_handler_disconnect');
        if (!session) {
          if (c.disconnected) gaps.add('duplicate_disconnect');
          c.disconnected = n; // Original B-08 handler record.
          slot.handlerClosed = true;
        } else {
          const field = slot.handlerClosed ? 'transport_disconnected' : 'disconnected';
          if (c[field]) gaps.add('duplicate_disconnect');
          c[field] = n;
        }
        break;
      }
      case 'udp':
        if (c.udp || row.port !== c.port) gaps.add('udp_port_mismatch');
        else c.udp = n;
        break;
      default: c[event] = n;
    }
  }

  function finish() {
    const connections = [...sessions.values()].map(({ c }) => c);
    const processFailed = failed || (closed && !closed.expected && !aborted);
    if ((!room && (!running || !closed)) || !connections.length) gaps.add('run_incomplete');
    for (const c of connections) {
      if (!c.server_instance_id || (!room && (running?.pid !== c.pid || running?.udpPort !== c.port))) gaps.add('process');
      // RoomService has no prototype TLS diagnostic. Never synthesize a ServerHello.
      if (!room && !c.server_hello) gaps.add('server_hello');
      if (!c.closed) gaps.add('session_close');
      const messages = c.requests.concat(c.pushes ?? []);
      const fault = c.error || c.timeout || c.rejected || c.frame_error || messages.some(r => r.write_timeout);
      if (c.accepted) {
        if (!c.stream || c.stream < c.accepted || (c.udp && c.udp < c.stream)) gaps.add('stream_order');
        if (!c.udp) gaps.add('udp');
        if (!c.connection_id || !c.requests.length) gaps.add('application');
        if (messages.some(r => !r.queued || (!r.written && !r.write_timeout))) gaps.add('reply');
        if (room && !(c.fin < c.disconnected && c.disconnected < c.udp && c.udp < c.closed)) gaps.add('shutdown_order');
      } else if (!fault) gaps.add('handshake_outcome');
      c.outcome = fault ? 'failed' : c.accepted && c.closed && c.udp ? 'completed' : 'unknown';
    }
    return {
      run_id, lines, files: ['environment.json', 'events.jsonl'],
      coverage: gaps.size ? 'incomplete' : 'complete', gaps: [...gaps],
      process: processFailed ? 'failed' : aborted ? 'aborted' : closed?.expected ? 'stopped' : 'unknown',
      failures: connections.filter(c => c.outcome === 'failed').length, connections,
    };
  }
  return { add, finish };
}
