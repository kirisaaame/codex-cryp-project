import { CARDS, RULESET, ERROR_TEXT } from '/shared/cards.mjs';
import { $, uid, notice } from '/ui.mjs';
import { beep, openSettings, restoreSettings } from '/settings.mjs';
import { createSession } from '../transport/session.mjs';
import { openWebSocket, transportName } from '../transport/websocket.mjs';
import { beginTrace, finishTrace, markUnconfirmed, resetPlayer, exportEvents } from '../visualization/player.mjs';
import { beginConnection, connectionReady, connectionFailed, connectionClosed } from '../visualization/connection.mjs';
import { state, me, peer, setScene, showScene, renderGame, renderControls, renderExperiment } from './view.mjs';

// The connection summary reads Error.message as a code. Keep the original
// WS/WSS notice as the cause, and only classify failures before socket open.
function openGameSocket(callbacks) {
  const socket = openWebSocket(callbacks);
  const ready = socket.ready.catch(cause => {
    throw new Error('transport_error', { cause });
  });
  return { ...socket, ready };
}

const waitingText = '正在等待服务端确认操作…';
const session = createSession(openGameSocket, {
  onMessage,
  onWaiting() { notice(waitingText); },
  onActivity(busy, uncertain) {
    state.busy = busy;
    state.uncertain = uncertain;
    renderControls();
  },
  onClose() {
    state.connected = false;
    connectionClosed();
    renderGame();
    notice('连接已断开，请重新开始。', 'error');
  },
  onError(message) { notice(message, 'error'); },
});

function buildCommand(type, payload) {
  return session.command(type, state.snapshot, payload);
}

async function request(command, { trace, certificate = false, track = true } = {}) {
  let attempt;
  try {
    return await session.request(command, track, () => {
      if (trace) attempt = beginTrace(command, trace, certificate);
    });
  } catch (error) {
    if (attempt) markUnconfirmed(attempt);
    throw error;
  }
}

function disconnect() {
  state.connected = false;
  connectionClosed();
  session.disconnect();
}

async function connect() {
  disconnect();
  Object.assign(state, {
    snapshot: null, lastPlay: null, selected: null, target: null, sceneResult: null, botPlayerId: null,
  });
  resetPlayer();
  renderGame();
  const connectionId = beginConnection(transportName);
  try {
    await session.connect();
    connectionReady({}, connectionId);
  } catch (error) {
    connectionFailed(error, connectionId);
    throw error;
  }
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

function onMessage(m, command) {
  if (m.type === 'HelloAck') state.connected = true;
  if (m.type === 'ControlResult' && m.payload.bot_player_id) { state.botPlayerId = m.payload.bot_player_id; renderGame(); }
  if (m.type === 'ControlResult' && m.payload.status === 'rejected' && command?.type === 'CertificateProbe') {
    finishTrace(m);
    notice(ERROR_TEXT[m.payload.code], 'error');
  }
  if (m.payload.snapshot) acceptSnapshot(m.payload.snapshot);
  if (m.type === 'CommandResult' || m.type === 'ProtocolError') {
    finishTrace(m);
    if (command?.type === 'PlayCard' && m.payload.status === 'applied') { state.lastPlay = structuredClone(command); beep(380); }
    if (m.type === 'ProtocolError' || m.payload.status === 'rejected') notice(ERROR_TEXT[m.payload.code] ?? m.payload.code, 'error');
    else if (m.payload.status === 'duplicate') {
      const verdict = { applied: '成功', noop: '无需变更', rejected: '拒绝' }[m.payload.original.status];
      notice(`${ERROR_TEXT.DUPLICATE_COMMAND}原裁决：${verdict}。`, 'success');
    }
    else if (command?.type === 'PlayCard') notice('出牌已确认。战斗状态来自权威服务端。', 'success');
    else if (command?.type === 'EndTurn') notice('已结束本回合，等待队友或敌方结算。');
    else if ($('#notice-text').textContent === waitingText) notice('操作已确认。', 'success');
    if (m.type === 'ProtocolError' && !m.payload.fatal && state.snapshot && command?.type === 'PlayCard') {
      request(buildCommand('SyncState'), { track: false }).catch(() => {});
    }
  }
  if (m.type === 'JoinRoomResult' && m.payload.status === 'rejected') notice(ERROR_TEXT[m.payload.code] ?? '加入失败。', 'error');
  if (m.type === 'CertificateResult') {
    state.sceneResult = m.payload;
    finishTrace(m);
    const result = m.payload.blocked ? '证书已拒绝' : m.payload.verified ? '证书验证通过' : '验证结果未判定';
    notice(`${result} · ${m.payload.code}（${m.payload.duration_ms} ms）`, m.payload.blocked || m.payload.verified ? 'success' : 'error');
    renderExperiment();
  }
}

async function quickStart(scenario = 'normal') {
  $('#scene-dialog').close(); setScene(scenario); notice('正在创建独立战斗房间…');
  await connect();
  const result = await request({ web_demo_version: 1, type: 'QuickStart', command_id: uid(), scenario, display_name: $('#player-name').value.trim() || '旅人' });
  if (result.type === 'ProtocolError' || result.payload.status === 'rejected') throw new Error(ERROR_TEXT[result.payload.code]);
  notice(scenario === 'normal' ? '战斗已开始。选择卡牌和目标，再确认出牌。AI 队友会在你结束回合后行动。' : '实验房间已创建。请按下方实验说明操作。', 'success');
  renderExperiment();
}
async function probeCertificate() {
  state.sceneResult = null;
  renderExperiment();
  const command = { web_demo_version: 1, type: 'CertificateProbe', command_id: uid(), case: state.certificateCase };
  await request(command, { trace: '服务器证书验证', certificate: true });
}

async function run(action) {
  try {
    await action();
  } catch (error) {
    const message = error.message === 'transport_error' ? error.cause?.message : error.message;
    notice(message || '操作失败。', 'error');
  }
}

export function initGame() {
  $('#room-id-input').addEventListener('input', e => e.target.setCustomValidity(''));
  $('#room-form').addEventListener('change', () => {
    $('#room-id-field').hidden = $('#room-form').elements.mode.value !== 'join';
    if ($('#room-id-field').hidden) $('#room-id-input').setCustomValidity('');
  });
  $('#room-form').addEventListener('submit', e => { e.preventDefault(); run(async () => {
    const mode = $('#room-form').elements.mode.value, name = $('#player-name').value.trim();
    let target = $('#room-id-input').value.trim();
    if (mode === 'join' && state.lan && target.startsWith('https://')) {
      const invite = URL.parse(target);
      if (!invite || invite.origin !== location.origin || invite.pathname !== '/') {
        $('#room-id-input').setCustomValidity('请使用当前房主生成的邀请链接。');
        $('#room-id-input').reportValidity();
        return;
      }
      target = invite.searchParams.get('room') ?? '';
    }
    if (!name) throw new Error('请填写玩家名称。');
    if (mode === 'join' && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(target)) {
      $('#room-id-input').setCustomValidity(state.lan ? '请粘贴完整邀请链接或房间 ID。' : '请粘贴完整房间 ID。');
      $('#room-id-input').reportValidity();
      return;
    }
    $('#room-dialog').close(); setScene('normal'); await connect();
    const response = await request(buildCommand('JoinRoom', { mode, target_room_id: mode === 'join' ? target : null, display_name: name, experiment_run_id: null }));
    if (response.type === 'JoinRoomResult' && response.payload.status !== 'rejected') {
      const created = state.lan ? '已建房。点击「分享邀请」，把链接发给同一局域网的队友。' : '房间已创建。复制房间 ID 或点击「邀请队友」打开第二个窗口。';
      notice(mode === 'create' ? created : '已加入房间。双方准备后由房主开始。', 'success');
    }
  }); });
  document.addEventListener('change', e => {
    if (e.target.id === 'certificate-case') state.certificateCase = e.target.value;
  });
  document.addEventListener('click', e => {
    const button = e.target.closest('button'); if (!button || button.disabled) return;
    if (button.dataset.close) { $(`#${button.dataset.close}`).close(); return; }
    if (button.dataset.scene) { showScene(button.dataset.scene); return; }
    if (button.dataset.toggle) { $(`#${button.dataset.toggle === 'flow' ? 'flow-panel' : 'scenes-panel'}`).classList.toggle('open'); return; }
    if (button.dataset.card) {
      state.selected = button.dataset.card; const card = state.snapshot.self_hand.find(c => c.card_instance_id === state.selected), d = CARDS[card.definition_id];
      state.target = d.kind === 'attack' ? { kind: 'enemy', entity_id: state.snapshot.enemy.entity_id } : d.kind === 'guard' ? { kind: 'self', entity_id: state.snapshot.viewer_player_id } : null; renderControls(); return;
    }
    run(async () => {
      switch (button.id) {
        case 'settings-top': case 'open-settings': openSettings(); break;
        case 'restore-settings': restoreSettings(); break;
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
        case 'invite-peer': {
          const url = new URL('/', location.origin);
          url.searchParams.set('room', state.snapshot.room_id);
          if (state.lan) {
            $('#lan-invite').value = url.href;
            $('#lan-copy').textContent = '复制链接';
            $('#lan-dialog').showModal();
            $('#lan-invite').select();
          } else {
            window.open(url.href, '_blank', 'noopener');
            notice('已打开第二个窗口，也可以复制房间 ID 邀请玩家。');
          }
          break;
        }
        case 'lan-copy':
          try {
            await navigator.clipboard.writeText($('#lan-invite').value);
            button.textContent = '已复制';
          } catch {
            $('#lan-invite').select();
            button.textContent = '请按 Ctrl+C';
          }
          break;
        case 'end-turn': await request(buildCommand('EndTurn'), { trace: '结束回合' }); break;
        case 'enemy-target': case 'self-target': case 'peer-target': {
          if (!button.classList.contains('targetable')) break;
          state.target = button.id === 'enemy-target' ? { kind: 'enemy', entity_id: state.snapshot.enemy.entity_id }
            : button.id === 'self-target' ? { kind: 'self', entity_id: state.snapshot.viewer_player_id } : { kind: 'player', entity_id: peer().player_id };
          renderControls(); break;
        }
        case 'cancel-card': state.selected = null; state.target = null; renderControls(); break;
        case 'confirm-card': {
          if (!state.selected || !state.target || state.busy) break;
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
        case 'retry-command': if (state.uncertain) { const command = state.uncertain; await request(command, { trace: '查询原请求裁决' }); } break;
        case 'export-events': exportEvents(state, transportName); break;
      }
    });
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { state.selected = null; state.target = null; renderControls(); } });
  window.addEventListener('pagehide', disconnect);
}
