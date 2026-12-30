export const MAX_FRAME = 65536;
export const LIMIT_MS = 5000;
const encoder = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function checkSize(n) {
  if (n < 1 || n > MAX_FRAME) throw new RangeError('FRAME_LENGTH');
}

export function encodeFrame(text) {
  if (typeof text !== 'string' || !text.isWellFormed()) throw new TypeError('UTF8');
  checkSize(text.length);
  const bytes = encoder.encode(text);
  checkSize(bytes.length);
  const frame = new Uint8Array(bytes.length + 4);
  new DataView(frame.buffer).setUint32(0, bytes.length);
  frame.set(bytes, 4);
  return frame;
}

// Each segment has a single deadline. Never allocate based on a partial header.
export function createDecoder(onText, onTimeout, max = MAX_FRAME) {
  const header = new Uint8Array(4);
  let part = header, used = 0, timer, stopped = false;

  function close() {
    stopped = true;
    clearTimeout(timer);
    part = header;
  }
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      close();
      onTimeout(new Error('FRAME_TIMEOUT'));
    }, LIMIT_MS);
  }
  function push(bytes) {
    let at = 0;
    try {
      while (!stopped && at < bytes.length) {
        if (part === header && !used) arm();
        const take = Math.min(bytes.length - at, part.length - used);
        part.set(bytes.subarray(at, at + take), used);
        at += take;
        used += take;
        if (used < part.length) continue;
        used = 0;
        if (part === header) {
          const size = new DataView(header.buffer).getUint32(0);
          checkSize(size);
          if (size > max) throw new RangeError('FRAME_LENGTH');
          part = new Uint8Array(size);
          arm();
        } else {
          clearTimeout(timer);
          const text = utf8.decode(part);
          part = header;
          onText(text);
        }
      }
    } catch (error) {
      close();
      throw error;
    }
  }
  function end() {
    const truncated = used || part !== header;
    close();
    if (truncated) throw new Error('TRUNCATED_FRAME');
  }
  return { push, end, close };
}
