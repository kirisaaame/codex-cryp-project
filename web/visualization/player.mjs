import { $, esc, icon, uid, notice } from '/ui.mjs';
import { settings } from '/settings.mjs';
import { topics, observation } from './lessons.mjs';
import { connectionSnapshot } from './connection.mjs';

const state = { trace: null, traces: [], animationStep: -1, paused: false, selected: null };
const nodes = [
  ['player_action', '玩家操作', 'play', '客户端事件', '浏览器记录你的操作，为这条指令分配请求 ID。重发时沿用原来的 ID。'],
  ['serialize', '消息序列化', 'code', '客户端事件', '浏览器把指令编码成 JSON。出牌消息包含卡牌、目标和当前回合等信息。'],
  ['transport_protect', '链路加密原理', 'shield', '教学示意'],
  ['transport_send', '消息发送', 'send', '客户端事件', '浏览器将消息放入 WebSocket 发送队列，等待服务端回执。'],
  ['decode', '消息解析', 'code', '服务端事件', '服务端检查消息版本、字段和取值范围。出牌消息中额外的伤害、能量或生命值会在这里被拒绝。'],
  ['authorize', '连接与权限', 'users', '服务端事件', '服务端根据连接识别玩家，核对玩家所属房间和操作权限。'],
  ['dedup', '重复请求检查', 'repeat', '服务端事件', '服务端按请求 ID 查找记录。内容相同就返回原裁决，内容冲突就拒绝请求。'],
  ['rule_check', '战斗规则校验', 'swords', '服务端事件', '服务端核对战斗和回合，检查卡牌归属、目标和剩余能量。'],
  ['state_commit', '权威状态提交', 'database', '服务端事件', '规则通过后，服务端一起保存战斗状态和命令记录，并更新版本号。'],
  ['receipt', '回执与状态同步', 'check', '客户端事件', '浏览器按请求 ID 匹配回执，根据服务端快照更新牌桌。'],
];
const certificateNodes = [nodes[0], nodes[3], ['certificate_verify', '服务器证书验证', 'certificate', '服务端 TLS 探针', 'TLS 客户端检查证书信任链，再核对证书里的名称是否匹配目标主机。'],
  ['receipt', '验证报告', 'check', '客户端事件', '浏览器展示证书验证结果、返回码和耗时。']];

function localEvent(command, node, outcome = 'passed', source = 'client_runtime') { return { event_id: uid(), trace_id: command.command_id, command_id: command.command_id, node, outcome, source }; }
export function beginTrace(command, label, certificate = false) {
  state.trace = { command_id: command.command_id, attempt_id: uid(), label, certificate, status: 'pending', code: null,
    events: [localEvent(command, 'player_action'), localEvent(command, 'serialize'), ...(!certificate ? [localEvent(command, 'transport_protect', 'info', 'teaching_model')] : []), localEvent(command, 'transport_send')] };
  state.selected = null;
  animationAccumulator = 0; state.animationStep = -1; state.paused = false; renderFlow();
  return state.trace.attempt_id;
}

export function markUnconfirmed(attempt) {
  if (state.trace?.attempt_id !== attempt || state.trace.status !== 'pending') return;
  state.trace.status = 'unconfirmed';
  renderFlow();
}

export function finishTrace(message) {
  const trace = state.trace;
  if (!trace || trace.command_id !== message.command_id || trace.events.some(e => e.node === 'receipt')) return;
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
  state.selected = null;
  state.trace = null;
  state.traces = [];
  state.paused = false;
  state.animationStep = -1;
  animationAccumulator = 0;
  renderFlow();
}

const topicPanel = $('#lesson-topics');
let topic = 0;
const topicButtons = topics.map(([label], index) => {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', () => { topic = index; showExplanation(); });
  topicPanel.append(button);
  return button;
});

function definitions() {
  return state.trace?.certificate ? certificateNodes : nodes;
}

function showExplanation() {
  const selected = definitions().find(([id]) => id === state.selected);
  const teaching = state.selected === 'transport_protect';
  topicPanel.hidden = !teaching;
  const note = $('#node-observation');
  note.hidden = true;
  note.textContent = '';
  if (!selected) {
    const certificate = state.trace?.certificate;
    $('#explanation-label').textContent = certificate ? '服务器的身份可信吗？' : '一次出牌经过哪些检查？';
    $('#node-explanation').textContent = certificate
      ? '点击「服务器证书验证」，查看证书信任链和主机名的验证结果。'
      : '点击「链路加密原理」了解消息如何受到保护，再沿节点查看服务端的裁决。';
    return;
  }
  const [node, title, , source, description] = selected;
  $('#explanation-label').textContent = title + ' · ' + source;
  topicButtons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === topic)));
  $('#node-explanation').textContent = teaching ? topics[topic][1] : description;
  const trace = state.trace;
  if (!trace || teaching || definitions().indexOf(selected) > state.animationStep) return;
  const event = trace.events.findLast(e => e.node === node);
  if (!event) return;
  note.textContent = observation(event, trace);
  note.hidden = false;
}

const labels = { passed: '✓', rejected: '×', entered: '进入', info: '提示', teaching: '示意', waiting: '·' };
const status = { pending: '等待服务端裁决', applied: '操作已确认', noop: '状态无需变更', duplicate: '重复请求已拦截',
  rejected: '请求已拒绝', blocked: '证书验证已拒绝', unconfirmed: '结果未判定' };

let renderedList;
function renderFlow() {
  const trace = state.trace, list = definitions();
  $('#trace-status').textContent = trace ? status[trace.status] : '等待玩家操作';
  $('#trace-id').textContent = `TRACE ${trace?.command_id.slice(0, 8).toUpperCase() ?? '—'}`;
  const holder = $('#flow-nodes');
  // Keep the same buttons while playing, including keyboard focus and selection.
  if (renderedList !== list) {
    holder.innerHTML = list.map(([id, title, glyph]) =>
      `<button type="button" class="flow-node" data-node="${id}"><span class="node-icon">${icon(glyph)}</span><span><span class="node-title">${esc(title)}</span><span class="node-source"></span></span><span class="node-state"></span></button>`
    ).join('');
    renderedList = list;
  }
  list.forEach(([node, , , source], i) => {
    const event = i <= state.animationStep && trace?.events.findLast(e => e.node === node);
    const teaching = node === 'transport_protect';
    const result = !event ? 'waiting' : teaching ? 'teaching' : event.outcome;
    const button = holder.children[i];
    button.dataset.state = result;
    button.classList.toggle('active', !!event && i === state.animationStep);
    button.classList.toggle('teaching', teaching);
    button.classList.toggle('passed', result === 'passed');
    button.classList.toggle('rejected', result === 'rejected');
    button.setAttribute('aria-pressed', String(node === state.selected));
    button.querySelector('.node-source').textContent = source + (event?.code ? ' · ' + event.code : '');
    button.querySelector('.node-state').textContent = result === 'info' && node === 'certificate_verify' ? '未判定'
      : result === 'info' && event.code === 'DUPLICATE_COMMAND' ? '重复' : labels[result];
  });
  showExplanation();
  $('#animation-progress').style.width = `${trace ? Math.max(0, (state.animationStep + 1) / list.length * 100) : 0}%`;
  $('#pause-animation').innerHTML = icon(state.paused ? 'play' : 'pause'); $('#pause-animation').setAttribute('aria-label', state.paused ? '继续动画' : '暂停动画');
}

let animationAccumulator = 0;
setInterval(() => {
  if (!state.trace || state.paused) return;
  // Keep the pointer on the last reported node until more evidence arrives.
  const next = definitions().findIndex(([id], i) => i > state.animationStep && state.trace.events.some(e => e.node === id));
  if (next < 0) return;
  animationAccumulator += 100 * settings.speed;
  if (animationAccumulator < 420) return;
  animationAccumulator = 0;
  state.animationStep = next;
  renderFlow();
}, 100);

$('#flow-nodes').addEventListener('click', event => {
  const button = event.target.closest('[data-node]');
  if (!button) return;
  state.selected = button.dataset.node;
  renderFlow();
  $('.node-explanation').scrollIntoView({ block: 'nearest' });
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
    traces: state.traces, connection: connectionSnapshot(), certificate_result: sceneResult, note: 'Runtime trace export, not the formal five-round performance report. No message payloads, private deck, keys or credentials.' };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `sgl-events-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notice('事件记录已导出。', 'success');
}
