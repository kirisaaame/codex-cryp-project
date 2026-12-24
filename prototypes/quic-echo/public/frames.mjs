import { selectTransport } from '/transport/index.mjs';
import { createSession } from '/transport/session.mjs';
import { endpoint, experiment } from '/transport/endpoint.mjs';

const { openTransport } = selectTransport();
document.querySelector('#endpoint').textContent = 'WebTransport · ' + endpoint;
if (experiment) {
  const label = document.querySelector('#experiment');
  label.hidden = false;
  label.textContent = experiment.scenario + ' · ' + experiment.run_id;
  document.querySelector('footer').textContent = experiment.scenario.startsWith('cert_')
    ? '本场景使用异常证书，预期在 Hello 前连接失败。具体原因请对照服务端记录。'
    : '本页只验证隔离连接和帧回执。尚未接入真实房间与出牌裁决。';
}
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
  let hello;
  const session = createSession(openTransport, {
    onActivity() {},
    onClose() { show('连接已结束。', 'error'); },
    onError(message) { show(message, 'error'); },
    onStatus({ state }) {
      if (state === 'connecting') show('正在建立 QUIC 连接…');
      if (state === 'ready') show('双向流已就绪，等待 HelloAck…');
    },
    onMessage(reply, request) {
      if (reply.type === 'HelloAck') hello = reply.payload;
      const row = rows.insertRow();
      for (const field of [reply.message_seq, request?.type, reply.payload.code ?? reply.type]) {
        row.insertCell().textContent = field;
      }
    },
  });
  try {
    await session.connect();
    const scenario = experiment?.scenario ?? 'normal';
    const runId = scenario === 'normal' ? null : experiment.run_id;
    if (hello.scenario !== scenario || hello.experiment_run_id !== runId || scenario.startsWith('cert_')) {
      throw new Error('服务端场景或实验编号与启动配置不符。');
    }
    const join = () => session.command('JoinRoom', null, {
      mode: 'create', target_room_id: null, display_name: document.querySelector('#name').value, experiment_run_id: runId,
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
