import { $, esc, icon, uid, notice } from '/ui.mjs';
import { settings } from '/settings.mjs';
import { topics, observation } from './lessons.mjs';
import { connectionSnapshot, currentConnectionTraceId } from './connection.mjs';

const state = { trace: null, traces: [], animationStep: -1, paused: false, selected: null };
// Client metadata keyed by command_id. The session owns the transport-level trace
// and feeds it back through applyTrace(); this module only decorates it with the
// local player action and the teaching-model node, then keeps one snapshot per
// attempt_id for the right-column animation and the event export.
const pending = new Map();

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

function localEvent(command_id, node, outcome = 'passed', source = 'client_runtime') {
  return { event_id: uid(), trace_id: command_id, command_id, node, outcome, source };
}

// Register the client-side metadata before the write. onSent later marks the
// attempt as written; until then applyTrace buffers instead of rendering, so a
// failed write never starts an animation.
export function startAttempt(command, label, certificate = false) {
  const meta = pending.get(command.command_id) ?? {};
  meta.label = label;
  meta.certificate = certificate;
  meta.sent = false;
  meta.record = null;
  pending.set(command.command_id, meta);
}

// onSent: the write completed. Reveal (and play once) whatever the session has
// already reported for this attempt.
export function markSent(command) {
  const meta = pending.get(command.command_id);
  if (!meta) return;
  meta.sent = true;
  if (meta.record) commit(meta, meta.record);
}

function traceStatus(record) {
  const receipt = record.steps.find(s => s.node === 'receipt');
  if (receipt) {
    const { result } = record;
    if (result === 'applied' || result === 'noop' || result === 'duplicate' || result === 'rejected') return result;
    if (result === 'CertificateResult') return 'pending'; // certificate verdict arrives separately
    return 'rejected'; // ProtocolError carries its code as result
  }
  if (record.steps.some(s => s.state === 'timeout')) return 'unconfirmed';
  return 'pending';
}

function traceCode(record) {
  for (const step of [...record.steps].reverse()) {
    if (step.code) return step.code;
  }
  return null;
}

// Build the teaching view: local player action and the teaching-model node wrap
// the session's transport-level steps. Server steps are passed through verbatim
// so the export stays comparable with the raw reply evidence.
function buildTrace(record, label, certificate) {
  const command_id = record.command_id;
  const byNode = node => record.steps.find(s => s.node === node);
  const events = [localEvent(command_id, 'player_action')];
  const serialize = byNode('serialize');
  if (serialize) events.push(serialize);
  if (!certificate) events.push(localEvent(command_id, 'transport_protect', 'info', 'teaching_model'));
  const transportSend = byNode('transport_send');
  if (transportSend) events.push(transportSend);
  for (const step of record.steps) {
    if (step.source === 'server_runtime' && step.node) events.push(step);
  }
  const receipt = byNode('receipt');
  if (receipt) events.push(receipt);
  return {
    command_id,
    attempt_id: record.attempt_id,
    connection_trace_id: record.connection_trace_id,
    label,
    certificate,
    status: traceStatus(record),
    code: traceCode(record),
    events,
  };
}

function commit(meta, record) {
  const trace = buildTrace(record, meta.label, meta.certificate);
  const existing = state.traces.findIndex(t => t.attempt_id === record.attempt_id);
  if (existing >= 0) state.traces[existing] = trace; else state.traces.push(trace);
  state.traces = state.traces.slice(-32);
  state.trace = trace;
  state.selected = null;
  if (existing < 0) {
    animationAccumulator = 0; state.animationStep = -1; state.paused = false;
  }
  renderFlow();
}

// onTrace: replace the snapshot for this attempt_id. Repeated notifications for
// the same attempt never append stale steps because the whole record is rebuilt.
export function applyTrace(record) {
  if (!record || record.kind !== 'command') return;
  // Drop late snapshots from an older connection before they can overwrite the
  // current summary or play an animation for a stale attempt.
  const current = currentConnectionTraceId();
  if (current && record.connection_trace_id && record.connection_trace_id !== current) return;
  const meta = pending.get(record.command_id);
  if (!meta) return;
  if (!meta.sent) { meta.record = record; return; }
  commit(meta, record);
}

// onWaiting: a tracked state change has been pending for 3s without a receipt.
export function markWaiting(command_id) {
  const trace = findTrace(command_id);
  if (!trace || trace.status !== 'pending') return;
  trace.status = 'waiting';
  renderFlow();
}

// onActivity: 7s without a receipt leaves the original request unconfirmed.
export function markUnconfirmed(command_id) {
  const trace = findTrace(command_id);
  if (!trace || ['applied', 'noop', 'duplicate', 'rejected', 'blocked', 'unconfirmed'].includes(trace.status)) return;
  trace.status = 'unconfirmed';
  renderFlow();
}

// CertificateResult has no evidence events; the verdict arrives through onMessage.
export function applyCertificateResult(payload, command_id) {
  const trace = state.trace;
  if (!trace || trace.command_id !== command_id || !trace.certificate) return;
  const verify = {
    event_id: payload.event_id, trace_id: command_id, command_id,
    node: 'certificate_verify', source: 'server_runtime', executor: payload.executor,
    outcome: payload.blocked ? 'rejected' : payload.verified ? 'passed' : 'info', code: payload.code,
  };
  const receiptIndex = trace.events.findIndex(e => e.node === 'receipt');
  if (receiptIndex >= 0) trace.events.splice(receiptIndex, 0, verify);
  else trace.events.push(verify);
  trace.status = payload.blocked ? 'blocked' : payload.verified ? 'applied' : 'unconfirmed';
  trace.code = payload.code;
  renderFlow();
}

function findTrace(command_id) {
  if (state.trace?.command_id === command_id) return state.trace;
  return [...state.traces].reverse().find(t => t.command_id === command_id);
}

export function resetPlayer() {
  state.selected = null;
  state.trace = null;
  state.traces = [];
  state.paused = false;
  state.animationStep = -1;
  animationAccumulator = 0;
  pending.clear();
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
const status = { pending: '等待服务端裁决', waiting: '正在等待服务端确认', applied: '操作已确认', noop: '状态无需变更', duplicate: '重复请求已拦截',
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
  // Room-code exports include nested command and server events. Redact only
  // the exported copy so replay and the live protocol keep their original IDs.
  const redact = window.sglRoom?.code ? (key, value) => key === 'room_id' ? null : value : null;
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, redact, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `sgl-events-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notice('事件记录已导出。', 'success');
}
