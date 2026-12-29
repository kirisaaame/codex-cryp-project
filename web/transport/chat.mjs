import { matches, parseStrict } from '../../protocol/schema.mjs';
import { createDecoder, encodeFrame, LIMIT_MS } from './frame.mjs';

const MAX = 4096;
const outgoing = ['open', 'cancel', 'handshake', 'record', 'close'];
const incoming = ['reject', 'bound', 'handshake', 'record', 'relay', 'close'];

// The shared schema interpreter doesn't implement oneOf. Select the unique
// envelope by kind and check the handshake's two direction branches here.
export function parseChat(text, schema, fromServer) {
  try {
    if (new TextEncoder().encode(text).length > MAX) throw new Error();
    const f = parseStrict(text);
    if (!(fromServer ? incoming : outgoing).includes(f.kind)) throw new Error();
    const def = schema.$defs[f.kind];
    if (!matches(def, f, schema)) throw new Error();
    if (def.oneOf && def.oneOf.filter(rule => matches(rule, f, schema)).length !== 1) throw new Error();
    if (f.data !== undefined && btoa(atob(f.data)) !== f.data) throw new Error();
    return f;
  } catch { throw new Error('BAD_FRAME'); }
}

export async function startChat(transport, signal, { onFrame, onClose = () => {} }, release) {
  const opening = AbortSignal.any([signal, AbortSignal.timeout(LIMIT_MS)]);
  const response = await fetch('/protocol/chat-v1.schema.json', { signal: opening });
  if (!response.ok) throw new Error('UNSUPPORTED');
  const schema = await response.json();
  opening.throwIfAborted();
  const aborted = Promise.withResolvers();
  const cancel = () => aborted.reject(new Error(signal.aborted ? 'ENDED' : 'TIMEOUT'));
  opening.addEventListener('abort', cancel, { once: true });
  let stream;
  try {
    const created = transport.createBidirectionalStream().then(s => {
      if (opening.aborted) {
        s.readable.cancel().catch(() => {});
        s.writable.abort().catch(() => {});
        throw new Error('ENDED');
      }
      return s;
    });
    stream = await Promise.race([created, aborted.promise]);
  } finally { opening.removeEventListener('abort', cancel); }

  const reader = stream.readable.getReader(), writer = stream.writable.getWriter();
  const queue = [];
  let closed = false, timer, ending = false, closeTimer, generation;
  const decoder = createDecoder(text => {
    const frame = parseChat(text, schema, true);
    if (frame.kind === 'bound') {
      if (generation !== undefined) return stop('BAD_ORDER');
      generation = frame.generation;
    }
    if (frame.kind === 'close' && frame.generation !== generation) return;
    onFrame(frame);
    if (frame.kind === 'reject' || frame.kind === 'close') stop(frame.reason);
  }, () => stop('TIMEOUT'), MAX);
  function abort() { stop('ENDED'); }
  function stop(code, graceful = false) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearTimeout(closeTimer);
    signal.removeEventListener('abort', abort);
    decoder.close();
    for (const pending of queue.splice(0)) pending.reject(new Error(code));
    reader.cancel().catch(() => {});
    if (graceful) {
      const deadline = setTimeout(() => writer.abort().catch(() => {}), 2000);
      writer.close().catch(() => {}).finally(() => clearTimeout(deadline));
    } else writer.abort().catch(() => {});
    release();
    onClose(code);
  }

  async function flush() {
    try {
      while (queue.length) {
        timer = setTimeout(() => stop('TIMEOUT'), ending ? 2000 : LIMIT_MS);
        await writer.write(queue[0].bytes);
        clearTimeout(timer);
        if (closed) return;
        queue.shift().resolve();
      }
      if (ending) stop('ENDED', true);
    } catch { stop('ENDED'); }
  }
  function enqueue(frame, first = false) {
    if (closed || ending) throw new Error('ENDED');
    if (queue.length >= 16) throw new Error('LIMIT');
    const text = JSON.stringify(frame);
    const { kind } = parseChat(text, schema, false);
    if (first !== (kind === 'open')) throw new Error('BAD_ORDER');
    ending = kind === 'cancel' || kind === 'close';
    if (ending) closeTimer = setTimeout(() => stop('TIMEOUT'), 2000);
    const pending = Promise.withResolvers();
    if (queue.push({ ...pending, bytes: encodeFrame(text) }) === 1) void flush();
    return pending.promise;
  }
  writer.closed.catch(abort);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  await enqueue({ v: 1, kind: 'open', purpose: 'tactics' }, true);
  void (async () => {
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) { decoder.end(); break; }
        decoder.push(value);
      }
      abort();
    } catch { stop('BAD_FRAME'); }
  })();
  return { send: frame => enqueue(frame), close: abort };
}
