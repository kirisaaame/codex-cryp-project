// Isolated proof only. One worker and one snow session per binding.
import init, { Session } from './chat_noise.js';
import { chatContext } from '/chat/context.mjs';
import { createOutbox } from '/chat/outbox.mjs';
import { parseChat } from '/transport/chat.mjs';
import { parseStrict } from '/protocol/strict.mjs';
import { bindChat, canSendChat, markConfirmSent, prepareUserMessage, receiveChatContent,
  setFingerprint, verifyLocalFingerprint } from '/chat/model.mjs';

let schema;
const ready = Promise.all([fetch('/protocol/chat-v1.schema.json').then(r => r.json()), init()]);
const enc = new TextEncoder(), dec = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
let session, state, snapshot, outbox, step = 1, deadline, timer, ended = false;
function end() {
  clearTimeout(timer);
  ended = true;
  session?.free();
  outbox?.close();
  session = state = snapshot = outbox = undefined;
}
function expire(ms) {
  clearTimeout(timer);
  deadline = performance.now() + ms;
  timer = setTimeout(end, ms);
}
function fail(code) { end(); return { code }; }
function frame(kind, fields, bytes) {
  const f = { v: 1, kind, generation: state.generation, direction: state.outgoingDirection,
    ...fields, data: btoa(String.fromCharCode(...bytes)) };
  return parseChat(JSON.stringify(f), schema, false);
}
function seal(message) {
  const bytes = enc.encode(JSON.stringify(message));
  try { return frame('record', { seq: message.seq }, session.seal(bytes)); }
  finally { bytes.fill(0); }
}
function finish() {
  const digest = session.finish();
  const fingerprint = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
  state = setFingerprint(state, fingerprint);
  expire(120000);
}
function process({ op, arg }) {
  if (ended || (deadline && performance.now() >= deadline)) return fail('ENDED');
  if (op === 'start' && !session) {
    snapshot = arg.snapshot;
    const context = chatContext(arg.instance, snapshot, arg.bound);
    state = bindChat(null, arg.bound);
    outbox = createOutbox(state);
    expire(15000);
    session = new Session(state.role === 'initiator', context);
    return {};
  }
  if (op === 'snapshot' && arg) { snapshot = arg; return {}; }
  if (!session) return fail('BAD_ORDER');
  if (op === 'relay') {
    const f = parseChat(JSON.stringify(arg), schema, true);
    return { released: outbox.relay(f) };
  }
  if (op === 'write' && step <= 3) {
    const result = frame('handshake', { step }, session.write_step());
    if (++step === 4) finish();
    return result;
  }
  if (op === 'receive') {
    const f = parseChat(JSON.stringify(arg), schema, true);
    if (f.generation !== state.generation) return { code: 'STALE' };
    if (f.direction !== state.incomingDirection) return fail('BAD_ORDER');
    const data = Uint8Array.from(atob(f.data), c => c.charCodeAt(0));
    if (step <= 3) {
      if (f.kind !== 'handshake' || f.step !== step) return fail('BAD_ORDER');
      session.read_step(data);
      if (++step === 4) finish();
      return {};
    }
    if (f.kind !== 'record') return fail('BAD_ORDER');
    if (f.seq < state.nextIncoming) return { code: 'DUPLICATE' };
    if (f.seq !== state.nextIncoming) return fail('GAP');
    const bytes = session.open(data);
    let inner;
    try { inner = parseStrict(dec.decode(bytes)); }
    catch { return fail('INVALID_CONTENT'); }
    finally { bytes.fill(0); }
    if (['v', 'generation', 'direction', 'seq'].some(k => inner?.[k] !== f[k])) return fail('BAD_ORDER');
    const result = receiveChatContent(state, inner, snapshot);
    if (!result.ok && result.code !== 'EXPIRED') return fail(result.code);
    state = result.state;
    if (canSendChat(state)) { clearTimeout(timer); deadline = null; }
    return { code: result.code, entry: result.entry, ready: canSendChat(state) };
  }
  if (op === 'fingerprint' && state.fingerprint) return state.fingerprint;
  if (op === 'verify' && state.fingerprint && !state.localVerified) {
    const result = verifyLocalFingerprint(state, arg);
    if (!result.ok) return fail(result.code);
    const record = outbox.send(result.confirm, seal);
    if (!record.code) state = result.state;
    return record;
  }
  // Called only after the harness writes the encrypted confirmation.
  if (op === 'confirmWritten' && state.localVerified && !state.confirmSent) {
    state = markConfirmSent(state);
    if (canSendChat(state)) { clearTimeout(timer); deadline = null; }
    return { ready: canSendChat(state) };
  }
  if (op === 'send') {
    const result = prepareUserMessage(state, arg, snapshot);
    if (!result.ok) return { code: result.code };
    // prepareUserMessage returns a proposed state. Commit only after admission.
    const record = outbox.send(result.plaintext, seal);
    if (!record.code) state = result.state;
    return record;
  }
  return fail(op === 'close' ? 'ENDED' : 'BAD_ORDER');
}
self.onmessage = async ({ data }) => {
  try {
    [schema] = await ready;
    postMessage(process(data));
  }
  catch { postMessage(fail(step <= 3 ? 'HANDSHAKE_FAILED' : 'AUTH_FAILED')); }
};
