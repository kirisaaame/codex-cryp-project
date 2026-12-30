// Local statuses are deliberately separate from v1 TeachingEvent nodes.
// Replay has no session handle, clock, ID generator or transport.
export function replayTrace(record, visit) {
  for (const step of record.steps) visit(step);
}

const LIMIT = 64;
const uuid = value => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value) ? value : null;

export function observe(callback, value) {
  if (!callback) return;
  try { Promise.resolve(callback(value)).catch(() => {}); } catch { /* observer only */ }
}

// One application handshake, separate from both command events and TLS probes.
export function connectionEvents(callback, trace_id) {
  let done = false;
  function emit(node, outcome, code) {
    if (done) return;
    done = node !== 'connection_start';
    observe(callback, Object.freeze({
      event_id: crypto.randomUUID(), trace_id, sequence: done ? 1 : 0,
      source: 'client_runtime', node, outcome, code,
    }));
  }
  emit('connection_start', 'entered', null);
  return {
    ready: () => emit('connection_ready', 'passed', null),
    failed: code => emit('connection_failed', 'rejected', code),
  };
}

export function connectionTrace(onTrace, connection_trace_id = crypto.randomUUID()) {
  let connection_id = null, server_instance_id = null, helloStarted = false;

  function create(kind, trace_id) {
    const steps = [];
    let sequence = 0, summarized = false;
    let command_id = null, attempt_id = null, room_id = null, battle_id = null;
    let request_type = null, result = null, revision = null;

    function publish() {
      const snapshot = Object.freeze({
        kind, connection_trace_id, server_instance_id, connection_id, trace_id, command_id, attempt_id, request_type,
        result, revision, summarized, steps: Object.freeze([...steps]),
      });
      // Rendering failures must never interrupt receipt delivery or cleanup.
      observe(onTrace, snapshot);
    }

    function state(value) {
      const last = steps.at(-1)?.state;
      if (last === value || last === 'failed' || last === 'closed') return;
      steps.push(Object.freeze({ source: 'client_runtime', state: value,
        ...(value === 'failed' ? { cause: 'undetermined' } : {}) }));
      publish();
    }

    function client(node, outcome) {
      steps.push(Object.freeze({
        event_id: crypto.randomUUID(), trace_id, command_id, room_id, battle_id,
        source: 'client_runtime', producer: 'client', sequence: sequence++,
        node, outcome, explanation_key: node + '.' + outcome, code: null, evidence_ref: null,
      }));
    }

    function start(message, type) {
      request_type = type;
      command_id = uuid(message.command_id);
      attempt_id = crypto.randomUUID();
      room_id = uuid(message.room_id);
      battle_id = uuid(message.battle_id);
    }

    function sent(failedStage) {
      client('serialize', failedStage === 'serialize' ? 'rejected' : 'passed');
      if (failedStage !== 'serialize') client('transport_send', failedStage === 'send' ? 'rejected' : 'passed');
      publish();
    }

    // Called only for a matched, schema-validated receipt. The server's
    // sequence is local to that producer, never compared to client sequence.
    function received(reply) {
      const { type, payload } = reply;
      const seen = new Set();
      for (const e of (payload.events ?? []).toSorted((a, b) => a.sequence - b.sequence)) {
        if (e.command_id !== command_id || e.trace_id !== command_id
          || e.explanation_key !== e.node + '.' + e.outcome || seen.has(e.event_id)) continue;
        seen.add(e.event_id);
        // Keep space for the receipt and, on Hello, a terminal status.
        if (steps.length >= LIMIT - (kind === 'connection' ? 2 : 1)) {
          summarized = true;
          break;
        }
        steps.push(Object.freeze({ ...e }));
      }
      result = type === 'ProtocolError' ? payload.code : payload.status ?? type;
      revision = payload.snapshot?.revision ?? null;
      client('receipt', 'passed');
      if (type === 'HelloAck') {
        server_instance_id = reply.server_instance_id;
        connection_id = payload.connection_id;
        state('hello_confirmed');
      } else publish();
    }
    return { state, start, sent, received };
  }

  const connection = create('connection', connection_trace_id);
  return {
    state: connection.state,
    attempt(message, type) {
      const id = uuid(message.command_id);
      if (!id) return;
      const trace = type === 'Hello' && !helloStarted ? connection : create('command', id);
      if (type === 'Hello') helloStarted = true;
      trace.start(message, type);
      return trace;
    },
  };
}
