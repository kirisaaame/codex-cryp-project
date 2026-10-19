import { CARDS, RULESET, ERROR_TEXT } from '/shared/cards.mjs';
import { matches } from './schema.mjs';

const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => crypto.randomUUID();
const icons = {
  bolt: '<path d="m13 2-8 12h6l-1 8 9-13h-7Z"/>',
  energy: '<path d="m12 2 8 5v10l-8 5-8-5V7Z"/><path d="m13 6-5 7h4l-1 5 5-8h-4Z"/>',
  shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z"/><path d="m8 11 3 3 5-6"/>',
  certificate: '<path d="M15 21H5V3h14v10M8 7h7M8 11h4"/><circle cx="17" cy="16" r="3"/><path d="m15 19-1 4 3-1 3 1-1-4"/>',
  cross: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6Z"/><path d="m4 4 2 2m12 12 2 2M4 20l2-2M18 6l2-2"/>',
  pulse: '<path d="m12 2 3 7 7 3-7 3-3 7-3-7-7-3 7-3Z"/><path d="m12 7 2 5-2 5-2-5Z"/>',
  swords: '<path d="m4 3 13 13M3 3h4l14 14-4 4L3 7Zm17 0-6 6m7-6h-4l-3 3M4 21l6-6M3 18l3 3m12-6 3 3"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3m1-16a3 3 0 0 1 0 6m5 10v-3a6 6 0 0 0-3-5"/>',
  layers: '<path d="m12 3 10 5-10 5L2 8Zm-9 9 9 5 9-5M3 17l9 5 9-5"/>',
  repeat: '<path d="m16 3 4 4-4 4M4 11V9a2 2 0 0 1 2-2h14M8 21l-4-4 4-4m12 0v2a2 2 0 0 1-2 2H4"/>',
  terminal: '<path d="M3 4h18v16H3Zm3 5 3 3-3 3m6 0h5"/>',
  settings: '<path d="m9 3-1 3-3 1-2 4 2 2v4l4 2 3-1 3 2 4-3v-4l2-2-2-4-4-1-1-3Z"/><circle cx="12" cy="12" r="3"/>',
  logout: '<path d="M9 3H4v18h5m6-15 6 6-6 6m-6-6h12"/>',
  activity: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  play: '<path d="m8 4 12 8-12 8Z"/>', pause: '<path d="M8 4v16M16 4v16"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h1M3 12h1M3 18h1"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v6h16v-6"/>',
  link: '<path d="m10 14 4-4m-6 6-2 2a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m4 0 2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" transform="translate(1 -1)"/>',
  close: '<path d="m5 5 14 14M19 5 5 19"/>',
  send: '<path d="m3 3 19 8-9 3-3 8Zm0 0 10 11"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  code: '<path d="m8 6-6 6 6 6m8-12 6 6-6 6m-3-16-2 20"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
};
function icon(name) { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] ?? icons.info}</svg>`; }
function hydrateIcons() { document.querySelectorAll('[data-icon]:not([data-hydrated])').forEach(el => { el.innerHTML = icon(el.dataset.icon); el.dataset.hydrated = '1'; }); }

const defaults = { volume: 0.7, sound: true, scale: 1, speed: 1 };
function validSettings(v) { return v && typeof v.sound === 'boolean' && Number.isFinite(v.volume) && v.volume >= 0 && v.volume <= 1 && Number.isFinite(v.scale) && v.scale >= .75 && v.scale <= 1.5 && [.5, 1, 2, 4].includes(v.speed); }
let settings = { ...defaults }, settingsError = false;
try { const stored = localStorage.getItem('sgl-settings-v1'); if (stored) { const v = JSON.parse(stored); if (!validSettings(v)) throw new Error(); settings = v; } } catch { settingsError = true; }
const state = { ws: null, connected: false, instance: null, sequence: 0, snapshot: null, selected: null, target: null,
  pending: new Map(), uncertain: null, scenario: 'normal', sceneChoice: 'normal', lastPlay: null,
  trace: null, traces: [], animationStep: -1, paused: false, sceneResult: null, certificateCase: 'untrusted', botPlayerId: null };
const busy = () => [...state.pending.values()].some(p => p.track) || Boolean(state.uncertain);
const scenes = {
  normal: { title: '合作战斗', subtitle: '并肩，击败训练守卫', description: '每一次出牌，都是一条可追踪的消息。观察它如何抵达服务端，并成为可信的战斗结果。', expected: '与 AI 队友进行一场完整合作战斗。卡牌效果由服务端计算并同步。' },
  cert: { title: '证书验证实验', subtitle: '确认对端，才开始信任', description: '用独立的本机 TLS 端点模拟不受信任证书或主机名不符。验证由服务端的 Node TLS 客户端执行，浏览器展示真实探针结果。', expected: 'TLS 验证保持开启。无效证书被拒绝，不创建游戏房间；不会将网络超时误算为证书拒绝。' },
  duplicate_request: { title: '重复请求实验', subtitle: '同一意图，只执行一次', description: '先打出一张牌，再原样重发已经处理的请求。相同请求 ID 不应再次扣能量、伤害敌人或移动卡牌。', expected: '服务端返回 DUPLICATE_COMMAND 和原裁决，战斗状态不再次变化。实验使用独立房间。' },
  forged_value: { title: '数值伪造实验', subtitle: '伤害，不由客户端说了算', description: '在出牌 JSON 中额外加入 damage、energy 或 hp=9999。严格消息合同会在进入规则层之前拒绝这些字段。', expected: '返回 UNKNOWN_FIELD，生命、能量、卡牌位置与 revision 不变；拦截节点是消息解析，不是 TLS。' },
};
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
const serverSchemaPromise = fetch('/protocol/server-message.schema.json').then(r => { if (!r.ok) throw new Error('无法加载接口合同'); return r.json(); });
let serverSchema;
serverSchemaPromise.then(s => { serverSchema = s; }).catch(e => notice(e.message, 'error'));

function notice(message, type = '') { $('#notice-text').textContent = message; $('#notice').className = `notice ${type}`; }
function localEvent(command, node, outcome = 'passed', source = 'client_runtime') { return { event_id: uid(), trace_id: command.command_id, command_id: command.command_id, node, outcome, source }; }
function beginTrace(command, label, certificate = false) {
  state.trace = { command_id: command.command_id, attempt_id: uid(), label, certificate, status: 'pending', code: null,
    events: [localEvent(command, 'player_action'), localEvent(command, 'serialize'), ...(!certificate ? [localEvent(command, 'transport_protect', 'info', 'teaching_model')] : []), localEvent(command, 'transport_send')] };
  state.animationStep = -1; state.paused = false; renderFlow();
}
function finishTrace(message) {
  if (state.trace?.command_id !== message.command_id) return;
  const trace = state.trace;
  trace.status = message.type === 'ProtocolError' ? 'rejected' : message.payload.status;
  trace.code = message.payload.code; trace.events.push(...(message.payload.events ?? []), localEvent({ command_id: message.command_id }, 'receipt'));
  state.traces.push(structuredClone(trace)); state.traces = state.traces.slice(-32); renderFlow();
}
function buildCommand(type, payload = {}) {
  const s = state.snapshot, battle = ['PlayCard', 'EndTurn', 'RestartBattle'].includes(type);
  return { protocol_version: 1, command_id: uid(), server_instance_id: type === 'Hello' ? null : state.instance,
    room_id: ['Hello', 'JoinRoom'].includes(type) ? null : s?.room_id ?? null,
    battle_id: battle ? s?.battle_id ?? null : null, round: ['PlayCard', 'EndTurn'].includes(type) ? s?.round ?? null : null, type, payload };
}
function request(command, { trace, certificate = false, track = true } = {}) {
  return new Promise((resolve, reject) => {
    if (state.ws?.readyState !== WebSocket.OPEN) { reject(new Error('连接未建立，请重新开始。')); return; }
    if (trace) beginTrace(command, trace, certificate);
    const timer = setTimeout(() => {
      state.pending.delete(command.command_id);
      if (command.protocol_version === 1 && !['Hello', 'JoinRoom', 'SyncState', 'LeaveRoom'].includes(command.type)) state.uncertain = command;
      renderControls(); notice('结果未确认，请查询原请求；不要把超时当作出牌失败。', 'error'); reject(new Error('请求确认超时。'));
    }, 7000);
    state.pending.set(command.command_id, { command, resolve, reject, timer, track });
    state.ws.send(JSON.stringify(command)); renderControls();
  });
}
function acceptSnapshot(s) {
  if (s.ruleset_version !== RULESET || !s.players.some(p => p.player_id === s.viewer_player_id)) throw new Error('快照规则集或玩家上下文不匹配。');
  if (state.snapshot && s.room_id !== state.snapshot.room_id) throw new Error('收到非当前房间快照。');
  if (state.snapshot && s.revision < state.snapshot.revision) return;
  const previous = state.snapshot;
  state.snapshot = s;
  if (state.selected && !s.self_hand.some(c => c.card_instance_id === state.selected)) { state.selected = null; state.target = null; }
  if (previous?.phase !== s.phase && ['Victory', 'Defeat'].includes(s.phase)) beep(s.phase === 'Victory' ? 660 : 180);
  if (previous && s.round > previous.round) notice(`第 ${s.round} 回合开始：能量与手牌已更新。`, 'success');
  if (s.phase === 'Aborted' || s.phase === 'Closed') notice('队友已离开，本局中止。请重新创建房间。', 'error');
  renderGame();
}
function onMessage(event, socket) {
  if (socket !== state.ws) return;
  try {
    const m = JSON.parse(event.data);
    if (m.protocol_version === 1) {
      if (!serverSchema || !matches(serverSchema, m)) throw new Error('服务端消息未通过接口合同校验。');
      if (state.instance && m.server_instance_id !== state.instance) throw new Error('服务端实例发生变化，请重新连接。');
      if (m.message_seq <= state.sequence) throw new Error('服务端消息序号异常。'); state.sequence = m.message_seq;
    } else if (m.protocol_version !== 'web-demo/1' || !['ControlResult', 'CertificateResult'].includes(m.type) || !m.payload || typeof m.command_id !== 'string') throw new Error('未知服务端消息。');
    const pending = state.pending.get(m.command_id);
    if (m.type === 'HelloAck') { state.instance = m.server_instance_id; state.connected = true; }
    if (m.type === 'ControlResult' && m.payload.bot_player_id) { state.botPlayerId = m.payload.bot_player_id; renderGame(); }
    if (m.payload.snapshot) acceptSnapshot(m.payload.snapshot);
    if (m.type === 'CommandResult' || m.type === 'ProtocolError') {
      finishTrace(m);
      if (pending?.command.type === 'PlayCard' && m.payload.status === 'applied') { state.lastPlay = structuredClone(pending.command); beep(380); }
      if (m.type === 'ProtocolError' || m.payload.status === 'rejected') notice(ERROR_TEXT[m.payload.code] ?? m.payload.code, 'error');
      else if (m.payload.status === 'duplicate') notice(`${ERROR_TEXT.DUPLICATE_COMMAND}原裁决：${m.payload.original.status === 'applied' ? '成功' : '拒绝'}。`, 'success');
      else if (pending?.command.type === 'PlayCard') notice('出牌已确认。战斗状态来自权威服务端。', 'success');
      else if (pending?.command.type === 'EndTurn') notice('已结束本回合，等待队友或敌方结算。');
      if (m.type === 'ProtocolError' && state.snapshot) request(buildCommand('SyncState'), { track: false }).catch(() => {});
    }
    if (m.type === 'JoinRoomResult' && m.payload.status === 'rejected') notice(ERROR_TEXT[m.payload.code] ?? '加入失败。', 'error');
    if (m.type === 'CertificateResult') {
      state.sceneResult = m.payload;
      const command = { command_id: m.command_id };
      state.trace.events.push({ event_id: m.payload.event_id, trace_id: m.command_id, command_id: m.command_id,
        node: 'certificate_verify', source: 'server_runtime', executor: m.payload.executor, outcome: m.payload.blocked ? 'rejected' : m.payload.verified ? 'passed' : 'info', code: m.payload.code }, localEvent(command, 'receipt'));
      state.trace.status = m.payload.blocked ? 'blocked' : m.payload.verified ? 'applied' : 'unconfirmed'; state.trace.code = m.payload.code;
      state.traces.push(structuredClone(state.trace)); state.traces = state.traces.slice(-32);
      notice(m.payload.blocked ? `真实 TLS 探针已拒绝证书：${m.payload.code}（${m.payload.duration_ms} ms）。未创建游戏房间。` : '探针未得到预期的证书拒绝，请查看实际结果。', m.payload.blocked ? 'success' : 'error');
      renderExperiment(); renderFlow();
    }
    if (pending) {
      clearTimeout(pending.timer); state.pending.delete(m.command_id);
      if (state.uncertain?.command_id === m.command_id) state.uncertain = null;
      pending.resolve(m);
    }
    renderControls();
  } catch (error) { notice(error.message, 'error'); state.ws?.close(); }
}
function disconnect() {
  const ws = state.ws; state.ws = null; state.connected = false;
  if (ws) ws.close();
  for (const p of state.pending.values()) { clearTimeout(p.timer); p.reject(new Error('连接已结束。')); }
  state.pending.clear(); state.uncertain = null;
}
async function connect() {
  await serverSchemaPromise;
  disconnect(); state.snapshot = null; state.instance = null; state.sequence = 0; state.lastPlay = null;
  state.selected = null; state.target = null; state.trace = null; state.traces = []; state.sceneResult = null; state.botPlayerId = null; renderGame(); renderFlow();
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/socket`); state.ws = socket;
  socket.addEventListener('message', e => onMessage(e, socket));
  socket.addEventListener('close', () => {
    if (state.ws !== socket) return;
    disconnect(); renderGame(); notice('连接已断开；旧对局不会自动恢复，可以重新开始。', 'error');
  });
  await new Promise((yes, no) => { socket.addEventListener('open', yes, { once: true }); socket.addEventListener('error', () => no(new Error('无法连接本机服务端，请确认 npm start 正在运行。')), { once: true }); });
  await request(buildCommand('Hello', { client_version: 'web-0.1.0' }));
}
async function quickStart(scenario = 'normal') {
  $('#scene-dialog').close(); setScene(scenario); notice('正在创建独立战斗房间…');
  await connect();
  const result = await request({ web_demo_version: 1, type: 'QuickStart', command_id: uid(), scenario, display_name: $('#player-name').value.trim() || '旅人' });
  if (result.payload.status === 'rejected') throw new Error(ERROR_TEXT[result.payload.code]);
  notice(scenario === 'normal' ? '战斗已开始。选择卡牌和目标，再确认出牌。AI 队友会在你结束回合后行动。' : '实验房间已创建。请按下方实验说明操作。', 'success');
  renderExperiment();
}
function setScene(scenario) {
  state.scenario = scenario; const scene = scenes[scenario];
  $('#scene-title').textContent = scene.subtitle; $('#scene-description').textContent = scene.description;
  $('#breadcrumb-current').textContent = scene.title;
  $('#page-title').innerHTML = scenario === 'normal' ? '余烬协定 <span>CO-OP BATTLE</span>' : `${esc(scene.title)} <span>SECURITY LAB</span>`;
  document.querySelectorAll('[data-scene]').forEach(el => el.classList.toggle('active', el.dataset.scene === scenario));
  $('#scenes-panel').classList.remove('open'); renderExperiment();
}
function showScene(scenario) {
  state.sceneChoice = scenario; const scene = scenes[scenario];
  $('#scene-dialog-title').textContent = scene.title; $('#scene-dialog-description').textContent = scene.description;
  $('#scene-dialog-expected').textContent = scene.expected; $('#scene-dialog').showModal();
}
async function probeCertificate() {
  const command = { web_demo_version: 1, type: 'CertificateProbe', command_id: uid(), case: state.certificateCase };
  await request(command, { trace: '服务器证书验证', certificate: true });
}
function me() { return state.snapshot?.players.find(p => p.player_id === state.snapshot.viewer_player_id); }
function peer() { return state.snapshot?.players.find(p => p.player_id !== state.snapshot.viewer_player_id); }
function updateBar(prefix, p, maximum = 40) {
  $(`#${prefix}-hp-label`).textContent = `${p?.max_hp ? p.hp : '—'} / ${maximum}`;
  $(`#${prefix}-hp-fill`).style.width = `${p?.max_hp ? p.hp / maximum * 100 : 100}%`;
  $(`#${prefix}-block`).textContent = `◇ ${p?.block ?? 0}`;
}
function renderGame() {
  const s = state.snapshot, self = me(), other = peer();
  const names = { Waiting: '等待准备', PlayerPhase: '玩家行动', Victory: '战斗胜利', Defeat: '战斗失败', Aborted: '战斗中止', Closed: '房间关闭' };
  $('#phase-pill').textContent = !state.connected && s ? '连接已断开' : names[s?.phase] ?? (state.scenario === 'cert' ? '独立证书实验' : '等待开始');
  $('#round-label').textContent = s?.round ? `第 ${s.round} 回合 · 战斗 1 / 1` : '战斗 1 / 1';
  $('#room-code-label').textContent = s ? `ROOM ${s.room_id.slice(0, 8).toUpperCase()}` : '未加入房间'; $('#copy-room').disabled = !s;
  $('#self-name').innerHTML = `${esc(self?.display_name ?? '你')} <small>PLAYER ${String(self?.seat ?? 1).padStart(2, '0')} · 你</small>`;
  $('#peer-name').innerHTML = `${esc(other?.display_name ?? '等待队友')} <small>${other?.player_id === state.botPlayerId ? 'SERVER BOT' : 'PLAYER 02'}</small>`;
  updateBar('self', self); updateBar('peer', other);
  $('#self-turn').textContent = self?.max_hp ? !self.hp ? '角色已倒下' : self.ended_turn ? '已结束回合' : '可以行动' : '等待连接';
  $('#peer-turn').textContent = other?.max_hp ? !other.hp ? '角色已倒下' : other.ended_turn ? '已结束回合' : '队友行动中' : '支持 AI 或真实玩家';
  $('#enemy-hp-fill').style.width = `${(s?.enemy?.hp ?? 60) / 60 * 100}%`; $('#enemy-hp-label').textContent = `${s?.enemy?.hp ?? 60} / 60`;
  $('#enemy-intent').style.opacity = s?.phase === 'Victory' ? '.2' : '1';
  $('#energy-value').textContent = s?.battle_id ? self.energy : '—';
  $('#energy-pips').innerHTML = [0, 1, 2].map(i => `<i class="${i < (self?.energy ?? 0) ? 'on' : ''}"></i>`).join('');
  const hand = s?.self_hand ?? [];
  $('#hand-count').textContent = s ? `${hand.length} 张` : '示例卡组'; $('#draw-count').textContent = self?.draw_count ?? '—'; $('#discard-count').textContent = self?.discard_count ?? '—';
  renderHand(); renderControls(); renderLog(); renderTargets();
  const overlay = $('#result-overlay'); overlay.hidden = !s || !['Victory', 'Defeat', 'Aborted', 'Closed'].includes(s.phase);
  if (!overlay.hidden) {
    const won = s.phase === 'Victory', terminal = ['Victory', 'Defeat'].includes(s.phase), host = s.host_player_id === s.viewer_player_id;
    overlay.innerHTML = `<span class="eyebrow">${won ? 'VICTORY' : s.phase === 'Defeat' ? 'DEFEAT' : 'CONNECTION ENDED'}</span><h2>${won ? '协作铸就胜利' : s.phase === 'Defeat' ? '遗迹仍待探索' : '本次战斗已中止'}</h2><p>${won ? '训练守卫已被击败。每一份战果，都来自服务端确认。' : terminal ? '调整出牌与防御节奏，再试一次。' : '连接中断后不恢复旧局，请重新创建房间。'}</p>${terminal && host && state.connected ? '<button class="button primary" id="restart-battle">再来一局</button>' : '<button class="button primary" id="new-demo">新建演示战斗</button>'}`;
  }
  hydrateIcons();
}
function renderHand() {
  const cards = state.snapshot ? state.snapshot.self_hand : ['spark_strike', 'iron_guard', 'field_mend', 'heavy_pulse', 'spark_strike'].map((definition_id, i) => ({ definition_id, card_instance_id: `preview-${i}` }));
  const self = me(), playable = state.connected && state.snapshot?.phase === 'PlayerPhase' && !self?.ended_turn && self?.hp > 0 && !busy();
  $('#hand').innerHTML = cards.map(c => { const d = CARDS[c.definition_id]; return `<button class="card ${d.kind} ${state.selected === c.card_instance_id ? 'selected' : ''}" data-card="${c.card_instance_id}" ${!playable || self.energy < d.cost ? 'disabled' : ''} aria-label="${d.name}，消耗 ${d.cost} 能量，${d.description}"><span class="card-top"><span class="card-cost">${d.cost}</span><span class="card-type">${d.kind === 'attack' ? '攻击' : d.kind === 'guard' ? '技能 · 防御' : '技能 · 治疗'}</span></span><span class="card-art">${icon(d.icon)}</span><h3>${d.name}</h3><span class="card-subtitle">${d.subtitle}</span><span class="card-desc">${d.description}</span><span class="card-flavor">${d.flavor}</span></button>`; }).join('');
  if (!cards.length) $('#hand').innerHTML = '<p class="log-placeholder">当前没有手牌。准备开战或等待下一回合补牌。</p>';
}
function renderControls() {
  const s = state.snapshot, self = me(), waiting = s?.phase === 'Waiting', host = s?.host_player_id === s?.viewer_player_id;
  if (waiting && state.connected) {
    $('#turn-actions').innerHTML = `<button class="button quiet" id="invite-peer">邀请队友${icon('link')}</button><button class="button quiet" id="ready-player" ${busy() ? 'disabled' : ''}>${self.ready ? '取消准备' : '准备'}</button>${host ? `<button class="button primary" id="start-battle" ${busy() || s.players.length !== 2 || !s.players.every(p => p.ready) ? 'disabled' : ''}>开始战斗${icon('arrow')}</button>` : ''}`;
  } else {
    $('#turn-actions').innerHTML = `${!s || !state.connected ? '<button class="button quiet" id="quick-start">' + icon('play') + '快速体验</button>' : ''}<button class="button primary" id="end-turn" ${!state.connected || s?.phase !== 'PlayerPhase' || self?.ended_turn || !self?.hp || busy() ? 'disabled' : ''}>${self?.ended_turn ? '等待队友' : '结束回合'}${icon('arrow')}</button>`;
  }
  $('#retry-command').hidden = !state.uncertain;
  $('#selection-bar').hidden = !state.selected;
  if (state.selected) {
    const card = s?.self_hand.find(c => c.card_instance_id === state.selected), name = CARDS[card?.definition_id]?.name;
    $('#selection-text').textContent = `${name ?? '卡牌'} → ${state.target?.kind === 'enemy' ? '训练守卫' : state.target?.entity_id === s?.viewer_player_id ? '自己' : state.target ? '队友' : '请选择自己或队友作为目标'}`;
    $('#confirm-card').disabled = !state.target || busy();
  }
  renderHand(); renderTargets(); renderExperiment();
}
function renderTargets() {
  for (const id of ['enemy-target', 'self-target', 'peer-target']) { $(`#${id}`).classList.remove('targetable', 'chosen-target'); }
  const card = state.snapshot?.self_hand.find(c => c.card_instance_id === state.selected); if (!card) return;
  const d = CARDS[card.definition_id];
  const ids = d.kind === 'attack' ? ['enemy-target'] : d.kind === 'guard' ? ['self-target'] : ['self-target', ...(peer()?.hp > 0 ? ['peer-target'] : [])];
  ids.forEach(id => $(`#${id}`).classList.add('targetable'));
  if (state.target) $(`#${state.target.kind === 'enemy' ? 'enemy-target' : state.target.entity_id === state.snapshot.viewer_player_id ? 'self-target' : 'peer-target'}`).classList.add('chosen-target');
}
function renderLog() {
  const s = state.snapshot;
  $('#revision-label').textContent = s ? `REV ${s.revision} · 权威快照` : '由服务端回执更新';
  if (!s?.public_log.length) { $('#battle-log-list').innerHTML = '<p class="log-placeholder">等待一场新的合作。出牌和结算结果将在这里留下记录。</p>'; return; }
  const name = id => id === s.enemy?.entity_id ? '训练守卫' : s.players.find(p => p.player_id === id)?.display_name ?? '玩家';
  const describe = e => ({ card_played: `${esc(name(e.actor_id))} 使用了 <b>${esc(CARDS[e.card_definition_id]?.name ?? '')}</b>`, damage: `训练守卫受到 <b>${e.amount}</b> 点伤害`, block: `${esc(name(e.target_id))} 获得 <b>${e.amount}</b> 点格挡`, heal: `${esc(name(e.target_id))} 触发 <b>${e.amount}</b> 点治疗（按生命上限结算）`, end_turn: `${esc(name(e.actor_id))} 结束回合`, enemy_action: `训练守卫攻击 ${esc(name(e.target_id))}，<b>${e.amount}</b> 点原始伤害`, round_started: '新回合开始，恢复能量并抽牌', victory: '训练守卫被击败，合作战斗胜利', defeat: '所有玩家倒下，战斗结束', aborted: '玩家断开，战斗中止' }[e.kind] ?? '状态更新');
  $('#battle-log-list').innerHTML = [...s.public_log].reverse().slice(0, 4).map(e => `<div class="log-row"><time>R${e.revision}</time><span>${describe(e)}</span></div>`).join('');
}
function renderExperiment() {
  const strip = $('#experiment-strip'); strip.hidden = state.scenario === 'normal'; if (strip.hidden) return;
  // Do not recreate a focused select on each incoming game message.
  const active = document.activeElement?.id, current = $('#forged-field')?.value ?? 'damage';
  if (state.scenario === 'cert') {
    strip.innerHTML = `<div><strong>真实 TLS 证书探针</strong><p>${state.sceneResult ? `${state.sceneResult.blocked ? '已拒绝' : '未得到预期拒绝'} · ${esc(state.sceneResult.code)} · ${state.sceneResult.duration_ms} ms` : '执行位置：本机 Node 服务端；不代表浏览器 WS 已加密。'}</p></div><div class="experiment-controls"><select id="certificate-case" aria-label="证书错误类型"><option value="untrusted">不受信任证书</option><option value="hostname">主机名不符</option></select><button class="button quiet" id="run-certificate" ${busy() ? 'disabled' : ''}>运行探针</button></div>`;
    $('#certificate-case').value = state.certificateCase;
  } else if (state.scenario === 'duplicate_request') {
    strip.innerHTML = `<div><strong>业务幂等实验</strong><p>${state.lastPlay ? `原样重发出牌 ${state.lastPlay.command_id.slice(0, 8)}；观察能量、生命与 REV。` : '先正常打出一张牌，再重发同一请求。'}</p></div><button class="button quiet" id="run-duplicate" ${!state.lastPlay || busy() || !state.connected ? 'disabled' : ''}>重发上次请求${icon('repeat')}</button>`;
  } else {
    strip.innerHTML = `<div><strong>客户端伪造数值</strong><p>额外字段 = 9999 · 预期在消息解析节点拒绝，状态不变。</p></div><div class="experiment-controls"><select id="forged-field" aria-label="伪造字段"><option value="damage">damage</option><option value="energy">energy</option><option value="hp">hp</option></select><button class="button quiet" id="run-forged" ${!state.snapshot?.self_hand.length || busy() || !state.connected ? 'disabled' : ''}>注入请求${icon('terminal')}</button></div>`;
    $('#forged-field').value = current;
  }
  if (active && $(`#${active}`)) $(`#${active}`).focus();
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

let audio;
function beep(frequency) {
  if (!settings.sound || !settings.volume) return;
  try {
    audio ??= new AudioContext(); audio.resume();
    const oscillator = audio.createOscillator(), gain = audio.createGain();
    oscillator.type = 'sine'; oscillator.frequency.value = frequency; gain.gain.setValueAtTime(settings.volume * .07, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(.001, audio.currentTime + .17); oscillator.connect(gain); gain.connect(audio.destination);
    oscillator.start(); oscillator.stop(audio.currentTime + .18);
  } catch { /* Visual result remains available on browsers without audio. */ }
}
function applySettings() { document.documentElement.style.setProperty('--ui-scale', settings.scale); $('#animation-speed').value = settings.speed; }
let settingsBefore, settingsSaved = false;
function fillSettings() {
  $('#volume-input').value = settings.volume; $('#sound-input').checked = settings.sound; $('#scale-input').value = settings.scale; $('#speed-input').value = settings.speed;
  $('#volume-output').textContent = `${Math.round(settings.volume * 100)}%`; $('#scale-output').textContent = `${Math.round(settings.scale * 100)}%`;
}
function openSettings() { settingsBefore = { ...settings }; settingsSaved = false; fillSettings(); $('#settings-dialog').showModal(); }
$('#settings-form').addEventListener('input', () => {
  settings = { volume: Number($('#volume-input').value), sound: $('#sound-input').checked, scale: Number($('#scale-input').value), speed: Number($('#speed-input').value) };
  applySettings(); $('#volume-output').textContent = `${Math.round(settings.volume * 100)}%`; $('#scale-output').textContent = `${Math.round(settings.scale * 100)}%`;
});
$('#settings-form').addEventListener('submit', e => {
  e.preventDefault();
  try { if (!validSettings(settings)) throw new Error('设置无效。'); localStorage.setItem('sgl-settings-v1', JSON.stringify(settings)); settingsSaved = true; $('#settings-dialog').close(); notice('偏好设置已保存到当前浏览器。', 'success'); }
  catch { notice('无法保存设置，保留原设置。请检查浏览器存储权限。', 'error'); }
});
$('#settings-dialog').addEventListener('close', () => { if (!settingsSaved && settingsBefore) settings = settingsBefore; applySettings(); });
$('#room-form').addEventListener('change', () => { $('#room-id-field').hidden = $('#room-form').elements.mode.value !== 'join'; });
$('#room-form').addEventListener('submit', e => { e.preventDefault(); run(async () => {
  const mode = $('#room-form').elements.mode.value, name = $('#player-name').value.trim(), target = $('#room-id-input').value.trim();
  if (!name || (mode === 'join' && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(target))) throw new Error('请填写有效的玩家名称和完整房间 ID。');
  $('#room-dialog').close(); setScene('normal'); await connect();
  const response = await request(buildCommand('JoinRoom', { mode, target_room_id: mode === 'join' ? target : null, display_name: name, experiment_run_id: null }));
  if (response.payload.status !== 'rejected') notice(mode === 'create' ? '房间已创建。复制房间 ID 或点击「邀请队友」打开第二个窗口。' : '已加入房间。双方准备后由房主开始。', 'success');
}); });
document.addEventListener('change', e => {
  if (e.target.id === 'animation-speed') { settings.speed = Number(e.target.value); }
  if (e.target.id === 'certificate-case') state.certificateCase = e.target.value;
});
const run = async action => { try { await action(); } catch (e) { notice(e.message || '操作失败。', 'error'); } };
document.addEventListener('click', e => {
  const button = e.target.closest('button'); if (!button || button.disabled) return;
  if (button.dataset.close) { $(`#${button.dataset.close}`).close(); return; }
  if (button.dataset.scene) { showScene(button.dataset.scene); return; }
  if (button.dataset.toggle) { $(`#${button.dataset.toggle === 'flow' ? 'flow-panel' : 'scenes-panel'}`).classList.toggle('open'); return; }
  if (button.dataset.node) {
    const def = [...nodes, ...certificateNodes].find(n => n[0] === button.dataset.node); $('#explanation-label').textContent = `${def[1]} · ${def[3]}`; $('#node-explanation').textContent = def[4]; return;
  }
  if (button.dataset.card) {
    state.selected = button.dataset.card; const card = state.snapshot.self_hand.find(c => c.card_instance_id === state.selected), d = CARDS[card.definition_id];
    state.target = d.kind === 'attack' ? { kind: 'enemy', entity_id: state.snapshot.enemy.entity_id } : d.kind === 'guard' ? { kind: 'self', entity_id: state.snapshot.viewer_player_id } : null; renderControls(); return;
  }
  run(async () => {
    switch (button.id) {
      case 'settings-top': case 'open-settings': openSettings(); break;
      case 'restore-settings': settings = { ...defaults }; fillSettings(); applySettings(); break;
      case 'room-button': $('#room-warning').hidden = !state.snapshot; $('#room-dialog').showModal(); break;
      case 'quick-start': case 'new-demo': if (state.snapshot) showScene('normal'); else await quickStart(); break;
      case 'start-scene':
        $('#scene-dialog').close();
        if (state.sceneChoice === 'cert') { setScene('cert'); await connect(); await probeCertificate(); }
        else await quickStart(state.sceneChoice); break;
      case 'run-certificate': if (!state.connected) await connect(); await probeCertificate(); break;
      case 'ready-player': await request(buildCommand('SetReady', { ready: !me().ready, lobby_generation: state.snapshot.lobby_generation })); break;
      case 'start-battle': await request(buildCommand('StartBattle', { lobby_generation: state.snapshot.lobby_generation })); break;
      case 'copy-room': await navigator.clipboard.writeText(state.snapshot.room_id); notice('已复制完整房间 ID。', 'success'); break;
      case 'invite-peer': window.open(`${location.origin}/?room=${state.snapshot.room_id}`, '_blank', 'noopener'); notice('已打开第二个窗口，也可以复制房间 ID 邀请玩家。'); break;
      case 'end-turn': await request(buildCommand('EndTurn'), { trace: '结束回合' }); break;
      case 'enemy-target': case 'self-target': case 'peer-target': {
        if (!button.classList.contains('targetable')) break;
        state.target = button.id === 'enemy-target' ? { kind: 'enemy', entity_id: state.snapshot.enemy.entity_id }
          : button.id === 'self-target' ? { kind: 'self', entity_id: state.snapshot.viewer_player_id } : { kind: 'player', entity_id: peer().player_id };
        renderControls(); break;
      }
      case 'cancel-card': state.selected = null; state.target = null; renderControls(); break;
      case 'confirm-card': {
        if (!state.selected || !state.target || busy()) break;
        const card = state.snapshot.self_hand.find(c => c.card_instance_id === state.selected);
        const command = buildCommand('PlayCard', { card_instance_id: state.selected, target: state.target });
        state.selected = null; state.target = null; await request(command, { trace: CARDS[card.definition_id].name }); break;
      }
      case 'run-duplicate': await request(structuredClone(state.lastPlay), { trace: '重发已处理请求' }); break;
      case 'run-forged': {
        const card = state.snapshot.self_hand[0], d = CARDS[card.definition_id];
        const target = d.kind === 'attack' ? { kind: 'enemy', entity_id: state.snapshot.enemy.entity_id } : { kind: 'self', entity_id: state.snapshot.viewer_player_id };
        const command = buildCommand('PlayCard', { card_instance_id: card.card_instance_id, target, [$('#forged-field').value]: 9999 });
        await request(command, { trace: '注入客户端伪造数值' }); break;
      }
      case 'restart-battle': {
        const hasBot = peer()?.player_id === state.botPlayerId; const r = await request(buildCommand('RestartBattle'));
        if (r.payload.status === 'applied' && hasBot) { await request(buildCommand('SetReady', { ready: true, lobby_generation: state.snapshot.lobby_generation })); await request(buildCommand('StartBattle', { lobby_generation: state.snapshot.lobby_generation })); } break;
      }
      case 'leave-game': $('#leave-dialog').showModal(); break;
      case 'confirm-leave':
        $('#leave-dialog').close(); if (state.connected && state.snapshot) await request(buildCommand('LeaveRoom')).catch(() => {});
        disconnect(); state.snapshot = null; state.selected = null; state.lastPlay = null; renderGame(); notice('已离开。你可以重新开始或加入新的房间。'); break;
      case 'pause-animation': state.paused = !state.paused; renderFlow(); break;
      case 'replay-animation': state.animationStep = -1; state.paused = false; renderFlow(); break;
      case 'retry-command': if (state.uncertain) { const command = state.uncertain; state.uncertain = null; await request(command, { trace: '查询原请求裁决' }); } break;
      case 'export-events': {
        const data = { exported_at: new Date().toISOString(), app: 'SecureGameLink Web 0.1', transport: location.protocol === 'https:' ? 'wss' : 'ws_unencrypted',
          scenario: state.scenario, room_id: state.snapshot?.room_id ?? null, experiment_run_id: state.snapshot?.experiment_run_id ?? state.sceneResult?.run_id ?? null,
          traces: state.traces, certificate_result: state.sceneResult, note: 'Runtime trace export, not the formal five-round performance report. No message payloads, private deck, keys or credentials.' };
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        const a = document.createElement('a'); a.href = url; a.download = `sgl-events-${Date.now()}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); notice('事件记录已导出，不包含原始请求正文或密钥。', 'success'); break;
      }
    }
  });
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { state.selected = null; state.target = null; renderControls(); } });
window.addEventListener('pagehide', disconnect);
applySettings(); hydrateIcons(); renderGame(); renderFlow();
if (settingsError) notice('浏览器设置无法读取，已使用内存默认值。可在设置中恢复保存。', 'error');
if (location.protocol === 'https:') {
  $('#transport-tag').innerHTML = '<i></i> 本机 WSS · TLS';
  $('#transport-explanation').textContent = '当前使用浏览器验证的 HTTPS / WSS。密码学内部步骤仍为教学示意；浏览器没有提供实际套件/密钥交换组信息。';
}
fetch('/api/health').then(r => r.json()).then(h => { if (!h.tls_lab) notice('TLS 探针未启用，其他游戏功能仍可使用。'); }).catch(() => notice('无法访问本机服务端。请用 npm start 启动并通过页面地址访问。', 'error'));
const invitedRoom = new URLSearchParams(location.search).get('room');
if (invitedRoom) { $('#room-id-input').value = invitedRoom; $('#room-form').elements.mode.value = 'join'; $('#room-id-field').hidden = false; $('#player-name').value = '旅人二'; $('#room-dialog').showModal(); }
