// References are one-based line numbers in events.jsonl. Numeric session
// numbers are process-local. Command IDs may recur even within a connection.
export function traceIndex(run_id) {
  const instances = new Map(), sessions = new Map(), streams = new Map();
  const pending = new Map(), gaps = new Set();
  let lines = 0, running, closed, failed, aborted, lastTime = -1;

  function add(row) {
    const n = ++lines;
    if (row.run_id !== run_id || row.elapsed_us < lastTime) throw new Error('Invalid evidence order');
    lastTime = row.elapsed_us;
    if (row.event === 'running') running = row;
    if (row.event === 'closed') closed = row;
    if (row.event === 'failed') failed = true;
    if (row.event === 'aborted') aborted = true;
    if (row.event !== 'rust') return;
    const { pid, observation: event, session, connection_id, command_id, message_seq } = row;
    const key = pid + '/' + session;
    const stream = pid + '/' + connection_id;
    if (!pending.has(pid)) pending.set(pid, new Set());
    const handshakes = pending.get(pid);
    switch (event) {
      case 'instance': instances.set(pid, row.server_instance_id); return;
      case 'startup_error': failed = true; return;
      case 'unrecognized': gaps.add('unrecognized_event'); return;
      case 'incoming': {
        if (sessions.has(key)) { gaps.add('duplicate_session'); return; }
        const c = { pid, session, server_instance_id: instances.get(pid), port: row.port, incoming: n, requests: [] };
        sessions.set(key, { c, waiting: new Map(), replies: new Map() });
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
        if (!waiting.has(command_id)) waiting.set(command_id, []);
        waiting.get(command_id).push(request);
        break;
      }
      case 'handled': {
        const request = waiting.get(command_id)?.at(-1);
        if (request) request.handled = n;
        else gaps.add('unmatched_handler');
        break;
      }
      case 'queued': {
        const request = waiting.get(command_id)?.shift();
        if (message_seq !== replies.size + 1) gaps.add('message_sequence');
        if (!request || replies.has(message_seq)) { gaps.add('unmatched_reply'); break; }
        Object.assign(request, { queued: n, message_seq, code: row.code });
        replies.set(message_seq, request);
        break;
      }
      case 'written':
      case 'write_timeout': {
        const request = replies.get(message_seq);
        if (request && !request.written && !request.write_timeout) request[event] = n;
        else gaps.add('unmatched_write');
        break;
      }
      case 'udp':
        if (row.port !== c.port) gaps.add('udp_port_mismatch');
        else c.udp = n;
        break;
      default: c[event] = n;
    }
  }

  function finish() {
    const connections = [...sessions.values()].map(({ c }) => c);
    const processFailed = failed || (closed && !closed.expected && !aborted);
    if (!running || !closed || !connections.length) gaps.add('run_incomplete');
    for (const c of connections) {
      if (!c.server_instance_id || running?.pid !== c.pid || running?.udpPort !== c.port) gaps.add('process');
      if (!c.server_hello) gaps.add('server_hello');
      if (!c.closed) gaps.add('session_close');
      const fault = c.error || c.timeout || c.rejected || c.frame_error || c.requests.some(r => r.write_timeout);
      if (c.accepted) {
        if (!c.stream || c.stream < c.accepted || (c.udp && c.udp < c.stream)) gaps.add('stream_order');
        if (!c.udp) gaps.add('udp');
        if (!c.connection_id || !c.requests.length) gaps.add('application');
        if (c.requests.some(r => !r.queued || (!r.written && !r.write_timeout))) gaps.add('reply');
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
