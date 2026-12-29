import { CARDS } from '/shared/cards.mjs';
import { $, esc, icon, hydrateIcons } from '/ui.mjs';
import { experiment, experimentBadgeText, experimentImpact, shortId } from './experiment.mjs';

export const state = {
  lan: false, connected: false, busy: false, uncertain: null, snapshot: null, selected: null, target: null,
  scenario: experiment?.scene ?? 'normal', sceneChoice: 'normal', lastPlay: null,
  sceneResult: null, certificateCase: 'untrusted', botPlayerId: null,
};

const scenes = {
  normal: { title: '合作战斗', subtitle: '并肩，击败训练守卫', description: '每一次出牌，都是一条可追踪的消息。观察它如何抵达服务端，并成为可信的战斗结果。', expected: '与 AI 队友进行一场完整合作战斗。卡牌效果由服务端计算并同步。' },
  cert: { title: '证书验证实验', subtitle: '服务器的身份可信吗？', description: '选择不受信任的证书或主机名不符，观察 TLS 客户端在哪一步中止握手。', expected: '「服务器证书验证」节点标出拒绝原因。对比两次实验的错误码。' },
  duplicate_request: { title: '重复请求实验', subtitle: '同一张牌会结算几次？', description: '打出一张牌，再原样重发。比较两次请求的 ID、能量、敌人生命和状态版本号。', expected: '「重复请求检查」命中记录，服务端返回 DUPLICATE_COMMAND 和原裁决，卡牌结算一次。' },
  forged_value: { title: '数值伪造实验', subtitle: '谁来决定这张牌的伤害？', description: '给出牌消息加上 damage、energy 或 hp 字段，填入 9999，观察服务端在哪一步拦截。', expected: '「消息解析」拒绝额外字段，返回 UNKNOWN_FIELD。生命、能量、手牌和状态版本号保持原值。' },
};

export function setScene(scenario) {
  state.scenario = scenario; const scene = scenes[scenario];
  $('#scene-title').textContent = scene.subtitle; $('#scene-description').textContent = scene.description;
  $('#breadcrumb-current').textContent = scene.title;
  $('#page-title').innerHTML = scenario === 'normal' ? '余烬协定 <span>CO-OP BATTLE</span>' : `${esc(scene.title)} <span>SECURITY LAB</span>`;
  document.querySelectorAll('[data-scene]').forEach(el => el.classList.toggle('active', el.dataset.scene === scenario));
  $('#scenes-panel').classList.remove('open'); renderExperiment();
}
export function showScene(scenario) {
  state.sceneChoice = scenario; const scene = scenes[scenario];
  $('#scene-dialog-title').textContent = scene.title; $('#scene-dialog-description').textContent = scene.description;
  $('#scene-dialog-expected').textContent = scene.expected; $('#scene-dialog').showModal();
}

export function me() { return state.snapshot?.players.find(p => p.player_id === state.snapshot.viewer_player_id); }
export function peer() { return state.snapshot?.players.find(p => p.player_id !== state.snapshot.viewer_player_id); }
function updateBar(prefix, p, maximum = 40) {
  $(`#${prefix}-hp-label`).textContent = `${p?.max_hp ? p.hp : '—'} / ${maximum}`;
  $(`#${prefix}-hp-fill`).style.width = `${p?.max_hp ? p.hp / maximum * 100 : 100}%`;
  $(`#${prefix}-block`).textContent = `◇ ${p?.block ?? 0}`;
}
export function renderGame() {
  const s = state.snapshot, self = me(), other = peer();
  const names = { Waiting: '等待准备', PlayerPhase: '玩家行动', Victory: '战斗胜利', Defeat: '战斗失败', Aborted: '战斗中止', Closed: '房间关闭' };
  const pill = !state.connected && s ? '连接已断开' : names[s?.phase] ?? (experiment?.fixed ? '等待加入实验' : state.scenario === 'cert' ? '独立证书实验' : '等待开始');
  $('#phase-pill').textContent = pill;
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
    overlay.innerHTML = `<span class="eyebrow">${won ? 'VICTORY' : s.phase === 'Defeat' ? 'DEFEAT' : 'CONNECTION ENDED'}</span><h2>${won ? '协作铸就胜利' : s.phase === 'Defeat' ? '遗迹仍待探索' : '本次战斗已中止'}</h2><p>${won ? '训练守卫已被击败。每一份战果，都来自服务端确认。' : terminal ? '调整出牌与防御节奏，再试一次。' : '连接已断开，请重新创建房间。'}</p>${terminal && host && state.connected ? '<button class="button primary" id="restart-battle">再来一局</button>' : '<button class="button primary" id="new-demo">新建演示战斗</button>'}`;
  }
  hydrateIcons();
}
function renderHand() {
  const cards = state.snapshot ? state.snapshot.self_hand : ['spark_strike', 'iron_guard', 'field_mend', 'heavy_pulse', 'spark_strike'].map((definition_id, i) => ({ definition_id, card_instance_id: `preview-${i}` }));
  const self = me(), playable = state.connected && state.snapshot?.phase === 'PlayerPhase' && !self?.ended_turn && self?.hp > 0 && !state.busy;
  $('#hand').innerHTML = cards.map(c => { const d = CARDS[c.definition_id]; return `<button class="card ${d.kind} ${state.selected === c.card_instance_id ? 'selected' : ''}" data-card="${c.card_instance_id}" ${!playable || self.energy < d.cost ? 'disabled' : ''} aria-label="${d.name}，消耗 ${d.cost} 能量，${d.description}"><span class="card-top"><span class="card-cost">${d.cost}</span><span class="card-type">${d.kind === 'attack' ? '攻击' : d.kind === 'guard' ? '技能 · 防御' : '技能 · 治疗'}</span></span><span class="card-art">${icon(d.icon)}</span><h3>${d.name}</h3><span class="card-subtitle">${d.subtitle}</span><span class="card-desc">${d.description}</span><span class="card-flavor">${d.flavor}</span></button>`; }).join('');
  if (!cards.length) $('#hand').innerHTML = '<p class="log-placeholder">当前没有手牌。准备开战或等待下一回合补牌。</p>';
}
export function renderControls() {
  const s = state.snapshot, self = me(), waiting = s?.phase === 'Waiting', host = s?.host_player_id === s?.viewer_player_id;
  if (waiting && state.connected) {
    $('#turn-actions').innerHTML = `<button class="button quiet" id="invite-peer">${state.lan ? '分享邀请' : '邀请队友'}${icon('link')}</button><button class="button quiet" id="ready-player" ${state.busy ? 'disabled' : ''}>${self.ready ? '取消准备' : '准备'}</button>${host ? `<button class="button primary" id="start-battle" ${state.busy || s.players.length !== 2 || !s.players.every(p => p.ready) ? 'disabled' : ''}>开始战斗${icon('arrow')}</button>` : ''}`;
  } else {
    const startLabel = experiment?.fixed ? '加入实验房间' : '快速体验';
    $('#turn-actions').innerHTML = `${!s || !state.connected ? '<button class="button quiet" id="quick-start">' + icon('play') + startLabel + '</button>' : ''}<button class="button primary" id="end-turn" ${!state.connected || s?.phase !== 'PlayerPhase' || self?.ended_turn || !self?.hp || state.busy ? 'disabled' : ''}>${self?.ended_turn ? '等待队友' : '结束回合'}${icon('arrow')}</button>`;
  }
  $('#retry-command').hidden = !state.uncertain;
  $('#selection-bar').hidden = !state.selected;
  if (state.selected) {
    const card = s?.self_hand.find(c => c.card_instance_id === state.selected), name = CARDS[card?.definition_id]?.name;
    $('#selection-text').textContent = `${name ?? '卡牌'} → ${state.target?.kind === 'enemy' ? '训练守卫' : state.target?.entity_id === s?.viewer_player_id ? '自己' : state.target ? '队友' : '请选择自己或队友作为目标'}`;
    $('#confirm-card').disabled = !state.target || state.busy;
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
export function renderExperiment() {
  const badge = $('#experiment-badge');
  badge.hidden = !experiment;
  if (experiment) {
    badge.textContent = experimentBadgeText();
    badge.dataset.state = experiment.invalid ? 'invalid' : 'active';
  }
  const strip = $('#experiment-strip');
  if (experiment?.invalid) {
    strip.hidden = false;
    strip.innerHTML = `<div><strong>独立实验配置无效</strong><p>${esc(experimentImpact())}</p></div>`;
    return;
  }
  if (experiment && experiment.scene === 'cert') {
    strip.hidden = false;
    strip.innerHTML = `<div><strong>独立证书实验 · ${esc(experiment.label)}</strong><p>${esc(experimentImpact())} 连接结果与失败类别以右侧「本次连接」为准。</p></div><span class="status-pill">仅看连接结果</span>`;
    return;
  }
  strip.hidden = state.scenario === 'normal'; if (strip.hidden) return;
  // Do not recreate a focused select on each incoming game message.
  const active = document.activeElement?.id, current = $('#forged-field')?.value ?? 'damage';
  if (state.scenario === 'cert') {
    strip.innerHTML = `<div><strong>TLS 证书验证</strong><p>${state.sceneResult ? `${state.sceneResult.blocked ? '已拒绝' : state.sceneResult.verified ? '已验证' : '未判定'} · ${esc(state.sceneResult.code)} · ${state.sceneResult.duration_ms} ms` : '选择证书错误类型，观察握手结果。'}</p></div><div class="experiment-controls"><select id="certificate-case" aria-label="证书错误类型"><option value="untrusted">不受信任证书</option><option value="hostname">主机名不符</option></select><button class="button quiet" id="run-certificate" ${state.busy ? 'disabled' : ''}>运行探针</button></div>`;
    $('#certificate-case').value = state.certificateCase;
  } else if (state.scenario === 'duplicate_request') {
    const fixed = experiment?.fixed ? `固定房间 ${shortId(experiment.roomId)}；` : '';
    strip.innerHTML = `<div><strong>业务幂等实验</strong><p>${state.lastPlay ? `${fixed}原样重发出牌 ${state.lastPlay.command_id.slice(0, 8)}，观察能量、生命与 REV。` : `${fixed}先正常打出一张牌，再重发同一请求。`}</p></div><button class="button quiet" id="run-duplicate" ${!state.lastPlay || state.busy || !state.connected ? 'disabled' : ''}>重发上次请求${icon('repeat')}</button>`;
  } else {
    const fixed = experiment?.fixed ? `固定房间 ${shortId(experiment.roomId)}；` : '';
    strip.innerHTML = `<div><strong>客户端伪造数值</strong><p>${fixed}选一个字段，注入 9999，观察消息解析结果。</p></div><div class="experiment-controls"><select id="forged-field" aria-label="伪造字段"><option value="damage">damage</option><option value="energy">energy</option><option value="hp">hp</option></select><button class="button quiet" id="run-forged" ${!state.snapshot?.self_hand.length || state.busy || !state.connected ? 'disabled' : ''}>注入请求${icon('terminal')}</button></div>`;
    $('#forged-field').value = current;
  }
  if (active && $(`#${active}`)) $(`#${active}`).focus();
}
