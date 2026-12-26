// Local connection observation view, separate from the play trace.
// Events follow protocol/connection-event.schema.json. On the current WebSocket
// demo the browser only knows that the connection started / became ready /
// failed; negotiated handshake parameters stay null and are omitted by the UI.
import { $, esc, icon, uid } from '/ui.mjs';
import { settings } from '/settings.mjs';

function transportLabel(transport = state.transport, mode = state.mode) {
  if (transport === 'wss') return mode === 'lan' ? '局域网 WSS · TLS 1.3' : '本机 WSS · TLS';
  if (transport === 'webtransport_quic') return '本机 QUIC';
  return '本机 WS · 明文';
}
const FAILURE_TEXT = { timeout: '连接超时', transport_error: '传输错误', unknown: '原因未确认' };
const FAILURE_CODES = ['timeout', 'transport_error', 'unknown'];
const NEGOTIATED_KEYS = ['alpn', 'tls_version', 'group', 'cipher'];
const NEGOTIATED_LABELS = { alpn: 'ALPN', tls_version: 'TLS 版本', group: '密钥交换组', cipher: '加密套件' };
const NEGOTIATED_VALUE = /^[a-zA-Z0-9_.-]{1,64}$/;

const nodes = [
  ['connection_start', '开始连接', 'play', '浏览器发起连接；此时尚未完成服务器身份验证与密钥协商。'],
  ['certificate_verify', '服务器身份验证', 'certificate', '连接层核对服务器证书信任链与主机名；结果只来自实际观测。'],
  ['key_exchange', '临时密钥协商', 'shield', 'TLS 1.3 中双方交换临时公钥（如 X25519），各自计算共享秘密。'],
  ['key_derive', 'HKDF 密钥派生', 'repeat', 'HKDF 结合共享秘密和握手记录，为不同方向派生独立密钥。'],
  ['connection_ready', '连接就绪', 'check', '连接与 Hello 确认完成，可以发送游戏指令。'],
];

let connectionSeq = 0;
const state = { trace: null, transport: null, mode: null, id: 0, selected: null, step: -1, played: null, timer: null };

const sourceLabel = source => ({ client_runtime: '客户端事件', server_runtime: '服务端事件' }[source] ?? '连接观测');
const failureLabel = code => FAILURE_TEXT[code] ?? FAILURE_TEXT.unknown;

function clearPlayback() {
  clearTimeout(state.timer);
  state.timer = null;
}

function pushEvent(node, outcome, code = null, extra = {}) {
  const trace = state.trace;
  const event = {
    event_id: uid(), trace_id: trace.trace_id, sequence: trace.events.length,
    source: 'client_runtime', node, outcome, code, ...extra,
  };
  trace.events.push(event);
  return event;
}

// Start a fresh connection trace. Reconnecting assigns a new trace_id and id.
export function beginConnection(transport = 'ws_unencrypted') {
  clearPlayback();
  state.transport = transport;
  state.id = ++connectionSeq;
  state.selected = null;
  state.step = 0;
  state.played = null;
  state.trace = { trace_id: uid(), status: 'connecting', code: null, events: [] };
  pushEvent('connection_start', 'entered');
  renderConnection();
  return state.id;
}

// Local vs LAN WSS label comes from /api/health mode.
export function setConnectionMode(mode = null) {
  if (state.mode === mode) return;
  state.mode = mode;
  renderConnection();
}

// Mark the current connection ready. Only the first terminal event is kept.
export function connectionReady(negotiated = {}, connectionId) {
  if (connectionId !== undefined && connectionId !== state.id) return;
  const trace = state.trace;
  if (!trace || trace.status !== 'connecting') return;
  const observed = {};
  for (const key of NEGOTIATED_KEYS) {
    const value = negotiated?.[key];
    observed[key] = typeof value === 'string' && NEGOTIATED_VALUE.test(value) ? value : null;
  }
  pushEvent('connection_ready', 'passed', null, { negotiated: observed });
  trace.status = 'ready';
  startPlayback(trace.trace_id);
}

export function failureCode(errorOrMessage = '') {
  const raw = typeof errorOrMessage === 'string' ? errorOrMessage : errorOrMessage?.message ?? '';
  if (FAILURE_CODES.includes(raw)) return raw;
  if (/超时/.test(raw)) return 'timeout';
  if (/无法连接本机服务端|连接已结束|连接未建立|连接中断|断开/.test(raw)) return 'transport_error';
  return 'unknown';
}

// Record a failed connection attempt. Transport failures never become certificate errors.
export function connectionFailed(errorOrMessage = 'unknown', connectionId) {
  if (connectionId !== undefined && connectionId !== state.id) return;
  const trace = state.trace;
  if (!trace || trace.status !== 'connecting') return;
  const code = failureCode(errorOrMessage);
  pushEvent('connection_failed', 'rejected', code);
  trace.status = 'failed';
  trace.code = code;
  state.step = nodes.length - 1;
  state.selected = null;
  renderConnection();
}

// The transport closed. A ready connection keeps its summary; a pending one fails as transport error.
export function connectionClosed() {
  const trace = state.trace;
  if (!trace) return;
  clearPlayback();
  if (trace.status === 'connecting') {
    pushEvent('connection_failed', 'rejected', 'transport_error');
    trace.status = 'failed';
    trace.code = 'transport_error';
  } else if (trace.status === 'ready') {
    trace.status = 'closed';
  }
  state.step = nodes.length - 1;
  renderConnection();
}

// Snapshot used by the event export. Contains only local connection observations.
export function connectionSnapshot() {
  const trace = state.trace;
  if (!trace) return null;
  return { trace_id: trace.trace_id, status: trace.status, code: trace.code, events: structuredClone(trace.events) };
}

function displayedEvent(trace, id) {
  if (!trace) return null;
  if (id === 'connection_ready') return trace.events.findLast(e => e.node === 'connection_ready' || e.node === 'connection_failed') ?? null;
  return trace.events.findLast(e => e.node === id) ?? null;
}

function readySummary(trace) {
  const ready = trace?.events.findLast(e => e.node === 'connection_ready');
  const negotiated = ready?.negotiated ?? {};
  const observed = NEGOTIATED_KEYS.filter(key => negotiated[key]);
  if (!observed.length) return '协商参数未报告。';
  return `协商摘要：${observed.map(key => `${NEGOTIATED_LABELS[key]} ${negotiated[key]}`).join(' · ')}。`;
}

function connectionSummary(trace) {
  if (!trace) return '尚无连接摘要。开始战斗或实验后，这里显示本次连接。';
  if (trace.status === 'connecting') return `正在建立连接（${transportLabel()}）……`;
  if (trace.status === 'failed') return `连接失败：${failureLabel(trace.code)}。失败类别来自客户端传输事件，尚未判定证书。`;
  const mode = state.transport === 'wss' ? (state.mode === 'lan' ? '局域网 WSS（TLS）连接。' : '本机 WSS（TLS）连接。')
    : state.transport === 'ws_unencrypted' ? '本机 WS 明文连接，未启用加密握手。'
      : '当前连接未报告传输参数。';
  const cert = trace.events.some(e => e.node === 'certificate_verify') ? '服务器身份验证见连接轨迹。' : '';
  const suffix = trace.status === 'closed' ? '连接已断开，以上为断开前的摘要。' : '';
  return `${mode}${readySummary(trace)}${cert}${suffix}`;
}

function statusOf(trace) {
  if (!trace) return { text: '尚未连接', tone: 'idle' };
  if (trace.status === 'connecting') return { text: '正在连接', tone: 'pending' };
  if (trace.status === 'ready') return { text: '连接就绪', tone: 'passed' };
  if (trace.status === 'failed') return { text: `连接失败 · ${failureLabel(trace.code)}`, tone: 'rejected' };
  return { text: '连接已断开', tone: 'closed' };
}

function renderConnection() {
  const holder = $('#connection-nodes');
  if (!holder) return;
  const trace = state.trace;
  const teachingReachable = !!trace && (trace.status === 'ready' || trace.status === 'closed');
  $('#connection-mode').textContent = trace ? transportLabel() : '尚未连接';
  const status = statusOf(trace);
  const statusEl = $('#connection-status');
  statusEl.textContent = status.text;
  statusEl.dataset.tone = status.tone;
  $('#connection-trace-id').textContent = `CONN ${trace ? trace.trace_id.slice(0, 8).toUpperCase() : '—'}`;
  holder.innerHTML = nodes.map(([id, title, glyph], i) => {
    const event = displayedEvent(trace, id);
    const teaching = (id === 'key_exchange' || id === 'key_derive') && teachingReachable;
    let stateName = 'waiting', sourceText = '', stateText = '·';
    if (event) {
      stateName = event.outcome;
      sourceText = sourceLabel(event.source) + (event.code ? ' · ' + event.code : '');
      stateText = { entered: '进入', passed: '✓', rejected: '×', info: '提示' }[event.outcome] ?? '·';
    } else if (teaching) {
      stateName = 'teaching'; sourceText = '教学示意'; stateText = '示意';
    } else if (id === 'certificate_verify' && teachingReachable) {
      sourceText = '未报告';
    }
    const active = state.step === i && (!!event || teaching) && state.step >= 0;
    return `<button type="button" class="conn-node ${stateName}${active ? ' active' : ''}" data-conn-node="${id}" data-state="${stateName}" data-event="${event?.node ?? ''}" aria-pressed="${state.selected === id}">
      <span class="node-icon">${icon(glyph)}</span>
      <span><span class="node-title">${esc(title)}</span><span class="node-source">${esc(sourceText)}</span></span>
      <span class="node-state">${stateText}</span>
    </button>`;
  }).join('');
  $('#connection-summary').textContent = connectionSummary(trace);
  renderConnectionExplanation();
}

function renderConnectionExplanation() {
  const box = $('#connection-explanation');
  if (!box) return;
  const trace = state.trace;
  const selected = nodes.find(([id]) => id === state.selected);
  if (!selected) {
    box.innerHTML = '<div class="eyebrow">本次连接</div><p>同一连接复用这份握手摘要，重新连接才会开启新轨迹。点击节点查看每一步。</p>';
    return;
  }
  const [id, title, , description] = selected;
  const event = displayedEvent(trace, id);
  const teaching = (id === 'key_exchange' || id === 'key_derive') && !!trace && (trace.status === 'ready' || trace.status === 'closed');
  const source = event ? sourceLabel(event.source) : teaching ? '教学示意' : '连接观测';
  let observed = '';
  if (event) {
    if (event.node === 'connection_failed') observed = `连接失败：${failureLabel(event.code)}。失败类别来自传输层事件。`;
    else if (id === 'connection_start') observed = '已进入：连接开始，尚未认证。';
    else if (id === 'connection_ready') observed = `连接已就绪。${readySummary(trace)}`;
    else if (id === 'certificate_verify') observed = event.outcome === 'passed' ? '证书信任链与主机名验证通过。' : `服务器身份验证被拒绝（${event.code}）。`;
  } else if (teaching) {
    const ready = trace.events.findLast(e => e.node === 'connection_ready');
    const value = id === 'key_exchange' ? ready?.negotiated?.group : ready?.negotiated?.cipher;
    observed = value ? `本次连接报告：${value}。` : '本次连接未报告协商参数。';
  } else if (id === 'certificate_verify') {
    observed = trace && (trace.status === 'ready' || trace.status === 'closed') ? '当前传输未报告证书验证结果。' : '连接未完成，此步骤留空。';
  } else if (trace?.status === 'failed') {
    observed = '连接失败，后续步骤留空。';
  }
  box.innerHTML = `<div class="eyebrow">${esc(title + ' · ' + source)}</div><p>${esc(description)}</p>${observed ? `<p class="connection-observation">${esc(observed)}</p>` : ''}`;
}

// The handshake summary plays once per connection; later plays reuse the same summary.
function startPlayback(traceId) {
  if (state.played === traceId) return;
  state.played = traceId;
  const trace = state.trace;
  if (!trace || trace.trace_id !== traceId) return;
  const sequence = trace.events.map(e => {
    const id = e.node === 'connection_failed' ? 'connection_ready' : e.node;
    return nodes.findIndex(([nodeId]) => nodeId === id);
  }).filter(i => i >= 0);
  state.step = sequence[0] ?? 0;
  renderConnection();
  let position = 1;
  const advance = () => {
    if (state.trace?.trace_id !== traceId) return;
    if (position >= sequence.length) { state.step = sequence.at(-1) ?? 0; renderConnection(); return; }
    state.step = sequence[position++];
    renderConnection();
    state.timer = setTimeout(advance, Math.max(120, 420 / settings.speed));
  };
  state.timer = setTimeout(advance, Math.max(120, 420 / settings.speed));
}

$('#connection-nodes')?.addEventListener('click', event => {
  const button = event.target.closest('[data-conn-node]');
  if (!button) return;
  state.selected = button.dataset.connNode;
  renderConnection();
  $('#connection-explanation')?.scrollIntoView({ block: 'nearest' });
});

renderConnection();