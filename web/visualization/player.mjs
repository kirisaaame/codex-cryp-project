import { $, esc, icon, uid, notice } from '/ui.mjs';
import { settings } from '/settings.mjs';

const state = { trace: null, traces: [], animationStep: -1, paused: false };
const nodes = [
  ['player_action', '玩家操作', 'play', '客户端事件', '客户端记录真实输入，但按钮是否可点不能代替服务端规则校验。'],
  ['serialize', '消息序列化', 'code', '客户端事件', '只编码卡牌实例、目标与请求上下文，不提交最终伤害或生命值。'],
  ['transport_protect', '链路加密原理', 'shield', '教学示意', 'TLS / AEAD 如何保护消息仅作原理示意。默认本机 HTTP / WS 没有加密，不能把这段动画当作实际密文处理。'],
  ['transport_send', '消息发送', 'send', '客户端事件', '浏览器写入 WebSocket 发送队列。写入成功不代表服务端已经执行。'],
  ['decode', '消息解析', 'code', '服务端事件', '服务端校验版本、字段和范围。未知伤害/生命字段在这里拒绝。'],
  ['authorize', '连接与权限', 'users', '服务端事件', '服务端使用当前连接绑定的玩家，而非相信客户端声称的玩家身份。'],
  ['dedup', '重复请求检查', 'repeat', '服务端事件', '同 ID 同内容返回原裁决；同 ID 不同内容拒绝。不重复计算卡牌效果。'],
  ['rule_check', '战斗规则校验', 'swords', '服务端事件', '验证当前战斗、回合、卡牌所有权、目标和能量。加密连接也可能携带非法操作。'],
  ['state_commit', '权威状态提交', 'database', '服务端事件', '只有规则通过才能一次性更新状态与命令记录；拒绝或重复没有新的提交。'],
  ['receipt', '回执与状态同步', 'check', '客户端事件', '客户端收到裁决后更新桌面。动画独立播放，不阻塞下一次操作。'],
];
const certificateNodes = [nodes[0], nodes[3], ['certificate_verify', '服务器证书验证', 'certificate', '服务端 TLS 探针', '真正的 Node TLS 客户端验证本机测试端点：不受信任证书或名称不符时握手失败。这不是浏览器 WS 的握手结果。'], nodes[9]];

function localEvent(command, node, outcome = 'passed', source = 'client_runtime') { return { event_id: uid(), trace_id: command.command_id, command_id: command.command_id, node, outcome, source }; }
export function beginTrace(command, label, certificate = false) {
  state.trace = { command_id: command.command_id, attempt_id: uid(), label, certificate, status: 'pending', code: null,
    events: [localEvent(command, 'player_action'), localEvent(command, 'serialize'), ...(!certificate ? [localEvent(command, 'transport_protect', 'info', 'teaching_model')] : []), localEvent(command, 'transport_send')] };
  animationAccumulator = 0; state.animationStep = -1; state.paused = false; renderFlow();
}

export function finishTrace(message) {
  const trace = state.trace;
  if (trace?.command_id !== message.command_id) return;
  const { payload, command_id } = message;
  if (message.type === 'CertificateResult') {
    trace.events.push({
      event_id: payload.event_id, trace_id: command_id, command_id,
      node: 'certificate_verify', source: 'server_runtime', executor: payload.executor,
      outcome: payload.blocked ? 'rejected' : payload.verified ? 'passed' : 'info', code: payload.code,
    });
    trace.status = payload.blocked ? 'blocked' : payload.verified ? 'applied' : 'unconfirmed';
  } else {
    trace.events.push(...(payload.events ?? []));
    trace.status = message.type === 'ProtocolError' ? 'rejected' : payload.status;
  }
  trace.code = payload.code;
  trace.events.push(localEvent({ command_id }, 'receipt'));
  state.traces.push(structuredClone(trace));
  state.traces = state.traces.slice(-32);
  renderFlow();
}

export function resetPlayer() {
  state.trace = null;
  state.traces = [];
  state.paused = false;
  state.animationStep = -1;
  animationAccumulator = 0;
  renderFlow();
}

function renderFlow() {
  const trace = state.trace, list = trace?.certificate ? certificateNodes : nodes;
  const status = { pending: '等待服务端裁决', applied: '操作已确认', noop: '状态无需变更', duplicate: '重复请求已拦截', rejected: '请求已拒绝', blocked: '证书验证已拒绝', unconfirmed: '结果未判定' };
  $('#trace-status').textContent = trace ? status[trace.status] ?? '等待玩家操作' : '等待玩家操作';
  $('#trace-id').textContent = `TRACE ${trace?.command_id.slice(0, 8).toUpperCase() ?? '—'}`;
  $('#flow-nodes').innerHTML = list.map(([node, title, glyph, source], i) => {
    const event = trace?.events.find(e => e.node === node), visible = i <= state.animationStep && event;
    const teaching = node === 'transport_protect', result = visible ? event.outcome === 'rejected' ? 'rejected' : 'passed' : '';
    return `<button class="flow-node ${teaching ? 'teaching' : ''} ${result} ${i === state.animationStep ? 'active' : ''}" data-node="${node}"><span class="node-icon">${icon(glyph)}</span><span><span class="node-title">${title}</span><span class="node-source">${source}${visible && event.code ? ' · ' + esc(event.code) : ''}</span></span><span class="node-state">${visible ? event.outcome === 'rejected' ? '×' : teaching ? '示意' : '✓' : '·'}</span></button>`;
  }).join('');
  $('#animation-progress').style.width = `${trace ? Math.max(0, (state.animationStep + 1) / list.length * 100) : 0}%`;
  $('#pause-animation').innerHTML = icon(state.paused ? 'play' : 'pause'); $('#pause-animation').setAttribute('aria-label', state.paused ? '继续动画' : '暂停动画');
}
let animationAccumulator = 0;
setInterval(() => {
  if (!state.trace || state.paused) return;
  animationAccumulator += 100 * settings.speed;
  if (animationAccumulator < 420) return; animationAccumulator = 0;
  const count = state.trace.certificate ? certificateNodes.length : nodes.length;
  if (state.animationStep < count - 1) { state.animationStep++; renderFlow(); }
}, 100);

$('#flow-nodes').addEventListener('click', event => {
  const button = event.target.closest('[data-node]');
  if (!button) return;
  const def = [...nodes, ...certificateNodes].find(n => n[0] === button.dataset.node);
  $('#explanation-label').textContent = `${def[1]} · ${def[3]}`;
  $('#node-explanation').textContent = def[4];
});

$('#pause-animation').addEventListener('click', () => {
  state.paused = !state.paused;
  renderFlow();
});
$('#replay-animation').addEventListener('click', () => {
  state.animationStep = -1;
  animationAccumulator = 0;
  state.paused = false;
  renderFlow();
});

export function exportEvents({ scenario, snapshot, sceneResult }, transport) {
  const data = { exported_at: new Date().toISOString(), app: 'SecureGameLink Web 0.1', transport,
    scenario, room_id: snapshot?.room_id ?? null, experiment_run_id: snapshot?.experiment_run_id ?? sceneResult?.run_id ?? null,
    traces: state.traces, certificate_result: sceneResult, note: 'Runtime trace export, not the formal five-round performance report. No message payloads, private deck, keys or credentials.' };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `sgl-events-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notice('事件记录已导出，不包含原始请求正文或密钥。', 'success');
}
