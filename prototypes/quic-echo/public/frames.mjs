import { selectTransport } from '/transport/index.mjs';
import { createSession } from '/transport/session.mjs';

const { openTransport } = selectTransport();
const status = document.querySelector('#status');
const button = document.querySelector('button');
const rows = document.querySelector('tbody');
function show(message, state = '') {
  status.textContent = message;
  status.dataset.state = state;
}

document.querySelector('form').addEventListener('submit', async event => {
  event.preventDefault();
  if (button.disabled) return;
  button.disabled = true;
  rows.replaceChildren();
  const session = createSession(openTransport, {
    onActivity() {},
    onClose() { show('连接已结束。', 'error'); },
    onError(message) { show(message, 'error'); },
    onStatus({ state }) {
      if (state === 'connecting') show('正在建立 QUIC 连接…');
      if (state === 'ready') show('双向流已就绪，等待 HelloAck…');
    },
    onMessage(reply, request) {
      const row = rows.insertRow();
      for (const field of [reply.message_seq, request?.type, reply.payload.code ?? reply.type]) {
        row.insertCell().textContent = field;
      }
    },
  });
  try {
    await session.connect();
    const join = () => session.command('JoinRoom', null, {
      mode: 'create', target_room_id: null, display_name: document.querySelector('#name').value, experiment_run_id: null,
    });
    const invalid = join();
    invalid.payload.damage = 20;
    const [denied, valid] = await Promise.all([session.request(invalid), session.request(join())]);
    if (denied.payload.code !== 'UNKNOWN_FIELD' || valid.payload.code !== 'SERVER_BUSY') {
      throw new Error('回执与预期不符。');
    }
    show('QUIC 验证通过 · 已收到 3 条回执，会话已关闭。', 'ok');
  } catch (error) {
    show('验证失败 · ' + error.message, 'error');
  } finally {
    session.disconnect();
    button.disabled = false;
  }
});
