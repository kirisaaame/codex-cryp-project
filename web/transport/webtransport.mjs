import { createDecoder, encodeFrame, LIMIT_MS } from './frame.mjs';
import { endpoint } from './endpoint.mjs';

export { endpoint };
export const transportName = 'webtransport_quic';

export function openWebTransport(callbacks) {
  return connect(callbacks, false);
}

// Only the explicit, trusted LAN entry may select this factory.
export function openLanWebTransport(callbacks) {
  if (callbacks.chat !== true) throw new Error('UNSUPPORTED');
  return connect(callbacks, true);
}

async function admit(writer, signal) {
  const response = await fetch('/api/lan/ticket', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin',
    redirect: 'error', cache: 'no-store', signal,
  });
  if (response.status !== 200 || response.redirected ||
      response.headers.get('content-type') !== 'application/octet-stream' ||
      !response.headers.get('cache-control')?.split(',').some(v => v.trim().toLowerCase() === 'no-store')) {
    throw new Error('LAN_ADMISSION_FAILED');
  }
  const ticket = new Uint8Array(await response.arrayBuffer());
  const prefix = new Uint8Array(36);
  try {
    if (ticket.byteLength !== 32 || signal.aborted) throw new Error('LAN_ADMISSION_FAILED');
    prefix.set([76, 65, 67, 49]); // ASCII LAC1
    prefix.set(ticket, 4);
    await writer.write(prefix);
  } finally {
    ticket.fill(0);
    prefix.fill(0);
  }
}

function connect({ onText, onClose, onStatus = () => {}, chat = false }, lan) {
  const admission = lan ? new AbortController() : null;
  if (typeof chat !== 'boolean') throw new Error('UNSUPPORTED');
  let activeChat;
  let transport, reader, writer, connecting, writing;
  let open = false, closed = false;
  const queue = [];
  const decoder = createDecoder(onText, stop);
  const { promise: ready, resolve, reject } = Promise.withResolvers();

  function status(state, reason, code) {
    onStatus({ source: 'client_runtime', mode: transportName, state, reason, ...(code && { code }) });
  }

  async function finish() {
    // Send FIN after the last reply and let Rust finish its half before closing
    // the session. A peer that never finishes cannot hold this open forever.
    const timer = setTimeout(() => transport.close(), LIMIT_MS);
    try {
      await writer.close();
      await reader.closed;
      await transport.closed;
    } catch {
      // The peer may have already ended the session.
    } finally {
      clearTimeout(timer);
      transport.close();
    }
  }

  function stop(error, code) {
    if (closed) return;
    closed = true;
    admission?.abort();
    activeChat?.abort();
    decoder.close();
    clearTimeout(connecting);
    clearTimeout(writing);
    reject(error ?? new Error('连接已结束。'));
    if (open && !error && !queue.length) {
      void finish();
    } else {
      for (const frame of queue.splice(0)) frame.reject(error ?? new Error('连接已结束。'));
      reader?.cancel().catch(() => {});
      writer?.abort().catch(() => {});
      transport?.close();
    }
    status(error ? 'failed' : 'closed', error?.message, code);
    onClose();
  }

  // Keep the in-flight frame in the queue so the cap includes blocked writes.
  async function flush() {
    try {
      while (queue.length) {
        writing = setTimeout(() => stop(new Error('WRITE_TIMEOUT'), 'timeout'), LIMIT_MS);
        await writer.write(queue[0].bytes);
        clearTimeout(writing);
        if (closed) return;
        queue.shift().resolve();
      }
    } catch (error) { stop(error); }
  }

  function send(text) {
    if (closed || !open) throw new Error('连接尚未就绪或已结束。');
    if (queue.length >= 128) throw new Error('发送队列已满。');
    const bytes = encodeFrame(text);
    const { promise, resolve, reject } = Promise.withResolvers();
    if (queue.push({ bytes, resolve, reject }) === 1) queueMicrotask(flush);
    return promise;
  }

  // Defer startup until the session has stored the synchronous channel handle.
  queueMicrotask(async () => {
    if (closed) return;
    try {
      status('connecting');
      connecting = setTimeout(() => stop(new Error('QUIC 连接超时。'), 'timeout'), LIMIT_MS);
      if (!globalThis.WebTransport) throw new Error('浏览器不支持 WebTransport。');
      const url = lan ? (await import('./lan-target.mjs')).lanTarget()
        : chat ? new URL('/game-chat', endpoint).href : endpoint;
      if (closed) return;
      transport = new WebTransport(url, { allowPooling: false, requireUnreliable: true });
      transport.closed.then(() => stop(), stop);
      await transport.ready;
      if (closed) return;
      const stream = await transport.createBidirectionalStream();
      if (closed) return;
      reader = stream.readable.getReader();
      writer = stream.writable.getWriter();
      writer.closed.catch(stop);
      if (lan) {
        try { await admit(writer, admission.signal); }
        catch { throw new Error('LAN_ADMISSION_FAILED'); }
        if (closed) return;
      }
      clearTimeout(connecting);
      open = true;
      status('ready');
      resolve();
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) {
          decoder.end();
          stop();
          break;
        }
        decoder.push(value);
      }
    } catch (error) { stop(error); }
  });

  async function openChat(callbacks) {
    if (!chat || closed || !open) throw new Error('UNSUPPORTED');
    if (activeChat) throw new Error('ALREADY_OPEN');
    const controller = new AbortController();
    activeChat = controller;
    const release = () => { if (activeChat === controller) activeChat = null; };
    try {
      const { startChat } = await import('./chat.mjs');
      return await startChat(transport, controller.signal, callbacks, release);
    } catch (error) {
      release();
      throw error;
    }
  }
  return { ready, send, close: () => stop(), openChat };
}
