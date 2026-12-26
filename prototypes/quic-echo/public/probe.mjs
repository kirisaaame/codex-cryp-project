export const endpoint = 'https://localhost:4433/game';

export function encodeId(id) {
  if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new RangeError('编号超出范围');
  const data = new Uint8Array(4);
  new DataView(data.buffer).setUint32(0, id);
  return data;
}

export async function readId(reader) {
  const bytes = new Uint8Array(4);
  let used = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (used + value.length > 4) throw new Error('回包过长');
    bytes.set(value, used);
    used += value.length;
  }
  if (used !== 4) throw new Error('回包不完整');
  return new DataView(bytes.buffer).getUint32(0);
}

export async function probe(id, onStage, signal) {
  const bytes = encodeId(id);
  if (!globalThis.WebTransport) throw new Error('当前浏览器不支持 WebTransport');
  const session = new WebTransport(endpoint, { allowPooling: false, requireUnreliable: true });
  let timer;
  let stage = '建立会话';
  const abort = () => session.close();
  signal.addEventListener('abort', abort, { once: true });
  async function exchange() {
    onStage(stage);
    await session.ready;
    stage = '创建双向流';
    onStage(stage);
    const { writable, readable } = await session.createBidirectionalStream();
    const writer = writable.getWriter();
    const reader = readable.getReader();
    try {
      stage = '发送编号';
      onStage(stage);
      await writer.write(bytes);
      await writer.close();
      stage = '等待回包';
      onStage(stage);
      const received = await readId(reader);
      if (received !== id) throw new Error('回包编号不匹配');
      return received;
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  }
  try {
    return await Promise.race([
      exchange(),
      session.closed.then(() => { throw new Error('会话提前结束'); }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('5 秒超时')), 5000);
      }),
    ]);
  } catch (error) {
    throw new Error(stage + '失败 · ' + (error.name === 'WebTransportError' ? '连接异常，原因未确认' : error.message));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    session.close();
  }
}
