import { sanitizeChatEvents } from '../chat/model.mjs';

const APP = 'SecureGameLink Web 0.1';
const NOTE = 'Runtime trace export, not the formal five-round performance report. No message payloads, private deck, keys or credentials.';
const CHAT_NOTE = 'Chat-enabled runtime trace export: raw session identifiers are omitted and diagnostic rows are anonymous. No chat plaintext, fingerprints, private deck, keys or credentials.';

function text(value, max = 160) {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function code(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function boolean(value) {
  return typeof value === 'boolean' ? value : null;
}

function negotiated(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const key of ['alpn', 'tls_version', 'group', 'cipher']) {
    const observed = value[key];
    out[key] = typeof observed === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(observed) ? observed : null;
  }
  return out;
}

// Whitelist only diagnostic observation fields. Raw IDs, payload fields, frame
// data and certificate material never enter a chat-enabled export.
function traceEvent(event, index) {
  if (!event || typeof event !== 'object') return { sequence: index };
  const out = { sequence: index };
  const node = text(event.node, 64);
  const source = text(event.source, 64);
  const outcome = text(event.outcome, 64);
  if (node) out.node = node;
  if (source) out.source = source;
  if (outcome) out.outcome = outcome;
  if (event.code != null) out.code = code(event.code) ?? 'UNKNOWN';
  if (event.executor) out.executor = text(event.executor, 64) ?? 'unknown';
  if (event.state) out.state = text(event.state, 64);
  if (event.cause) out.cause = code(event.cause) ?? 'undetermined';
  if (event.negotiated) out.negotiated = negotiated(event.negotiated);
  return out;
}

function sanitizeTraces(traces) {
  if (!Array.isArray(traces)) return [];
  return traces.map((trace, index) => {
    if (!trace || typeof trace !== 'object') return { trace: index + 1, events: [] };
    const out = { trace: index + 1 };
    if (trace.label) out.label = text(trace.label, 160) ?? 'anonymous';
    out.certificate = Boolean(trace.certificate);
    if (trace.status) out.status = code(trace.status);
    if (trace.code != null) out.code = code(trace.code) ?? 'UNKNOWN';
    out.events = Array.isArray(trace.events) ? trace.events.map(traceEvent) : [];
    return out;
  });
}

function sanitizeConnection(connection) {
  if (!connection || typeof connection !== 'object') return connection ?? null;
  const out = {
    status: connection.status ? code(connection.status) : null,
    code: connection.code != null ? (code(connection.code) ?? 'unknown') : null,
    events: Array.isArray(connection.events) ? connection.events.map(traceEvent) : [],
  };
  return out;
}

function sanitizeCertificateResult(result) {
  if (!result || typeof result !== 'object') return result ?? null;
  const out = {};
  if (result.case) out.case = text(result.case, 64);
  if (result.source) out.source = text(result.source, 64);
  if (result.executor) out.executor = text(result.executor, 64);
  if ('verified' in result) out.verified = boolean(result.verified);
  if ('blocked' in result) out.blocked = boolean(result.blocked);
  if (result.code != null) out.code = code(result.code) ?? 'UNKNOWN';
  if (result.category) out.category = text(result.category, 64);
  if ('duration_ms' in result) out.duration_ms = finite(result.duration_ms);
  if ('protocol' in result) out.protocol = text(result.protocol, 64);
  if ('cipher' in result) out.cipher = text(result.cipher, 64);
  return out;
}

// Redact the serialized copy only. Single-stream traces share objects with replay.
export function serializeExport(data, roomCodeMode = false) {
  const redact = (key, value) => key === 'room_id' ? null : value;
  return JSON.stringify(data, roomCodeMode ? redact : null, 2);
}

export function buildExport({ scenario, snapshot, sceneResult, transport, traces, connection, chatEvents = [], chatEnabled = false }) {
  const sanitizedChat = sanitizeChatEvents(chatEvents);
  // Keep the selected entry mode as the primary signal: chat_events is empty
  // before the first chat opens and again after a chat is closed.
  const chatUsed = chatEnabled === true || (Array.isArray(chatEvents) && chatEvents.length > 0);
  const base = { exported_at: new Date().toISOString(), app: APP, transport, scenario };
  if (!chatUsed) {
    // Preserve the original single-stream export shape and identifiers.
    return {
      ...base,
      room_id: snapshot?.room_id ?? null,
      experiment_run_id: snapshot?.experiment_run_id ?? sceneResult?.run_id ?? null,
      traces,
      connection,
      certificate_result: sceneResult,
      chat_events: sanitizedChat,
      note: NOTE,
    };
  }
  return {
    ...base,
    room_id: null,
    experiment_run_id: null,
    traces: sanitizeTraces(traces),
    connection: sanitizeConnection(connection),
    certificate_result: sanitizeCertificateResult(sceneResult),
    chat_events: sanitizedChat,
    privacy: 'anonymized_for_chat_export',
    note: CHAT_NOTE,
  };
}
