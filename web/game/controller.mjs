import { CARDS, RULESET, ERROR_TEXT } from '/shared/cards.mjs';
import { $, uid, notice } from '/ui.mjs';
import { beep, openSettings, restoreSettings } from '/settings.mjs';
import { createSession } from '../transport/session.mjs';
import { selectTransport, entryMode } from '../transport/index.mjs';
import { startAttempt, markSent, applyTrace, markWaiting, markUnconfirmed, applyCertificateResult, resetPlayer, exportEvents } from '../visualization/player.mjs';
import { applyConnectionEvent, applyTransportStatus, connectionClosed } from '../visualization/connection.mjs';
import { state, me, peer, setScene, showScene, renderGame, renderControls, renderExperiment } from './view.mjs';
import { experiment, experimentImpact, helloMismatch, joinRoomPayload, shortId } from './experiment.mjs';
import { createTacticsChat } from '../chat/ui.mjs';
import { createTacticsChatController } from '../chat/controller.mjs';

// Shared entry selection: static HTTPS -> QUIC, Node WS/WSS -> explicit control.
const { openTransport, transportName } = selectTransport(entryMode());
const chatSupported = transportName === 'webtransport_quic';
let serverInstanceId = null;

const waitingText = '正在等待服务端确认操作…';
const focusTopic = topic => document.dispatchEvent(new CustomEvent('sgl-focus-topic', { detail: { topic } }));
const session = createSession(openTransport, {
  onMessage,
  onConnectionEvent(event) {
    applyConnectionEvent(event, transportName);
    if (['connection_start', 'connection_ready', 'connection_failed'].includes(event?.node)) focusTopic('cert');
  },
  onStatus(event) { applyTransportStatus(event); },
  onTrace(record) {
    applyTrace(record);
    if (record?.kind === 'command' && record.steps?.some(step => step.node === 'receipt')) {
      if (record.request_type === 'PlayCard') focusTopic('play');
      else if (record.request_type === 'CertificateProbe') focusTopic('cert');
    }
  },
  onWaiting({ command_id }) { markWaiting(command_id); notice(waitingText); },
  onActivity(busy, uncertain) {
    state.busy = busy;
    state.uncertain = uncertain;
    if (uncertain) markUnconfirmed(uncertain.command_id);
    renderControls();
  },
  onClose() {
    state.connected = false;
    connectionClosed();
    chatController.lifecycleReset();
    renderGame();
    notice('连接已断开，请重新开始。', 'error');
  },
  onError(message) { notice(message, 'error'); },
});

const chatUi = createTacticsChat({
  mount: $('#chat-mount'),
  traceMount: $('#chat-trace-mount'),
  available: chatSupported,
  getSnapshot: () => state.snapshot,
  onIntent: intent => handleChatIntent(intent),
});
const chatController = createTacticsChatController({
  openChat: callbacks => session.openChat(callbacks),
  canChat: () => chatSupported && session.canChat(),
  getInstance: () => serverInstanceId,
  getSnapshot: () => state.snapshot,
  view: chatUi,
  available: chatSupported,
});

async function handleChatIntent(intent) {
  switch (intent?.type) {
    case 'open':
      if (!chatSupported) throw new Error('当前入口不支持战术通讯（需要本机 QUIC 加密入口）。');
      if (!state.connected || !state.snapshot) throw new Error('请先连接并加入房间。');
      if (!session.canChat()) {
        throw new Error('当前是默认单流入口，不含战术通讯。请在「双人联机」中由双方勾选「启用战术通讯（/game-chat）」后重新连接。');
      }
      return await chatController.open();
    case 'cancel': return await chatController.cancel();
    case 'close': return await chatController.close();
    case 'verify': return await chatController.verify(intent.fingerprint);
    case 'send-text': return await chatController.sendText(intent.text);
    case 'send-marker': return await chatController.sendMarker(intent.mark);
    default: return false;
  }
}

function buildCommand(type, payload) {
  return session.command(type, state.snapshot, payload);
}

async function request(command, { trace, certificate = false, track = true } = {}) {
  if (trace) startAttempt(command, trace, certificate);
  return await session.request(command, track, () => {
    if (trace) markSent(command);
  });
}

function disconnect() {
  state.connected = false;
  connectionClosed();
  chatController.lifecycleReset();
  serverInstanceId = null;
  session.disconnect();
}

async function connect({ chat = false } = {}) {
  if (experiment?.invalid) throw new Error(`独立实验配置无效：${experiment.invalid}`);
  if (chat && !chatSupported) throw new Error('当前入口不支持战术通讯（需要本机 QUIC 加密入口）。');
  disconnect();
  session.setChatEnabled(Boolean(chat) && chatSupported);
  Object.assign(state, {
    snapshot: null, lastPlay: null, selected: null, target: null, sceneResult: null, botPlayerId: null,
  });
  resetPlayer();
  renderGame();
  const ack = await session.connect();
  serverInstanceId = ack?.server_instance_id ?? null;
  const mismatch = helloMismatch(experiment, ack?.payload);
  if (mismatch) {
    disconnect();
    renderGame();
    throw new Error(mismatch);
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
  chatController.syncSnapshot(s);
  renderGame();
}

function onMessage(m, command) {
  if (m.type === 'HelloAck') {
    state.connected = true;
    serverInstanceId = m.server_instance_id ?? serverInstanceId;
  }
  if (m.type === 'ControlResult' && m.payload.bot_player_id) { state.botPlayerId = m.payload.bot_player_id; renderGame(); }
  if (m.type === 'ControlResult' && m.payload.status === 'rejected' && command?.type === 'CertificateProbe') {
    notice(ERROR_TEXT[m.payload.code], 'error');
  }
  if (m.payload.snapshot) acceptSnapshot(m.payload.snapshot);
  if (m.type === 'CommandResult' || m.type === 'ProtocolError') {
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
    applyCertificateResult(m.payload, m.command_id);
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
    notice(error?.message || '操作失败。', 'error');
  }
}

function prepareRoomDialog() {
  if (!experiment?.fixed) return;
  $('#room-form').elements.mode.value = 'join';
  $('#room-id-input').value = experiment.roomId;
  $('#room-id-field').hidden = true;
  $('#room-dialog .segmented').hidden = true;
  $('#chat-entry-row').hidden = true;
  $('#room-dialog-copy').textContent = `固定实验房间 ${shortId(experiment.roomId)}：本页由独立实验实例提供，输入称呼后加入本轮固定开局，不能新建房间。`;
}

let enteredDedicatedRoom = false;
function openRoomDialog() {
  // The launcher publishes one room only. A second JoinRoom would orphan the shared code.
  if (enteredDedicatedRoom) {
    if (state.connected && state.snapshot?.phase === 'Waiting' && me()?.player_id === state.snapshot.host_player_id) {
      $('#invite-peer').click();
    } else {
      notice('此窗口已绑定当前房间。要换房，请关闭窗口并重新打开联机入口。');
    }
    return;
  }
  if (experiment?.invalid) throw new Error(`独立实验配置无效：${experiment.invalid}`);
  prepareRoomDialog();
  $('#chat-entry-row').hidden = !chatSupported || Boolean(experiment);
  $('#room-warning').hidden = !state.snapshot;
  $('#room-dialog').showModal();
}

export function initGame() {
  $('#chat-entry-row').hidden = !chatSupported || Boolean(experiment);
  $('#room-id-input').addEventListener('input', e => e.target.setCustomValidity(''));
  $('#room-form').addEventListener('change', () => {
    if (experiment?.fixed) { $('#room-id-field').hidden = true; return; }
    $('#room-id-field').hidden = $('#room-form').elements.mode.value !== 'join';
    if ($('#room-id-field').hidden) $('#room-id-input').setCustomValidity('');
  });
  $('#room-form').addEventListener('submit', e => { e.preventDefault(); run(async () => {
    const fixed = Boolean(experiment?.fixed);
    const mode = fixed ? 'join' : $('#room-form').elements.mode.value, name = $('#player-name').value.trim();
    let target = fixed ? experiment.roomId : $('#room-id-input').value.trim();
    if (!fixed && mode === 'join' && state.lan && target.startsWith('https://')) {
      const invite = URL.parse(target);
      if (!invite || invite.origin !== location.origin || invite.pathname !== '/') {
        $('#room-id-input').setCustomValidity('请使用当前房主生成的邀请链接。');
        $('#room-id-input').reportValidity();
        return;
      }
      target = invite.searchParams.get('room') ?? '';
    }
    if (!name) throw new Error('请填写玩家名称。');
    if (!fixed && mode === 'join' && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(target)) {
      $('#room-id-input').setCustomValidity(state.lan ? '请粘贴完整邀请链接或房间 ID。' : '请粘贴完整房间 ID。');
      $('#room-id-input').reportValidity();
      return;
    }
    $('#room-dialog').close();
    setScene(experiment?.invalid ? 'normal' : experiment?.scene ?? 'normal');
    const chatEntry = !fixed && chatSupported && Boolean($('#chat-entry-input')?.checked);
    await connect({ chat: chatEntry });
    const response = await request(buildCommand('JoinRoom', joinRoomPayload(experiment, { mode, target, name })));
    if (response.type === 'JoinRoomResult' && response.payload.status !== 'rejected') {
      if (state.lan && window.sglRoom?.code) enteredDedicatedRoom = true;
      if (fixed) {
        notice(experiment.scenario === 'duplicate_request'
          ? '已加入固定实验房间。先正常打出一张牌，再点击「重发上次请求」。'
          : '已加入固定实验房间。选择伪造字段后点击「注入请求」，每条拒绝后页面会自动发送合法同步。', 'success');
      } else {
        const created = state.lan && window.sglRoom?.code ? '房间已创建。点「分享邀请」复制房间码。'
          : state.lan ? '已建房。点击「分享邀请」，把链接发给同一局域网的队友。' : '房间已创建。复制房间 ID 或点击「邀请队友」打开第二个窗口。';
        notice(mode === 'create' ? created : '已加入房间。双方准备后由房主开始。', 'success');
      }
    }
  }); });
  if (experiment) {
    const scene = experiment.invalid ? 'normal' : experiment.scene;
    state.sceneChoice = scene;
    setScene(scene);
    prepareRoomDialog();
    renderExperiment();
    notice(experimentImpact(), experiment.invalid ? 'error' : '');
  }
  document.addEventListener('change', e => {
    if (e.target.id === 'certificate-case') state.certificateCase = e.target.value;
  });
  document.addEventListener('click', e => {
    const button = e.target.closest('button'); if (!button || button.disabled) return;
    if (button.dataset.close) { $(`#${button.dataset.close}`).close(); return; }
    if (button.dataset.scene) {
      if (experiment) {
        notice(experiment.invalid ? `独立实验配置无效：${experiment.invalid}` : `当前是固定场景「${experiment.label}」的独立实验页面，不能在本页切换场景；请由启动器结束本实例后重新启动实验。`, 'error');
        return;
      }
      showScene(button.dataset.scene); return;
    }
    if (button.dataset.toggle) { $(`#${button.dataset.toggle === 'flow' ? 'flow-panel' : 'scenes-panel'}`).classList.toggle('open'); return; }
    if (button.dataset.card) {
      state.selected = button.dataset.card; const card = state.snapshot.self_hand.find(c => c.card_instance_id === state.selected), d = CARDS[card.definition_id];
      state.target = d.kind === 'attack' ? { kind: 'enemy', entity_id: state.snapshot.enemy.entity_id } : d.kind === 'guard' ? { kind: 'self', entity_id: state.snapshot.viewer_player_id } : null; renderControls(); return;
    }
    run(async () => {
      switch (button.id) {
        case 'settings-top': case 'open-settings': openSettings(); break;
        case 'restore-settings': restoreSettings(); break;
        case 'room-button': openRoomDialog(); break;
        case 'quick-start': case 'new-demo':
          if (state.lan && window.sglRoom?.code) { notice('当前为联机专用窗口，体验其他场景请另开普通页面。'); break; }
          if (experiment?.fixed) { openRoomDialog(); break; }
          if (state.snapshot) showScene('normal');
          else await quickStart(experiment?.invalid ? 'normal' : experiment?.scene ?? 'normal');
          break;
        case 'start-scene':
          $('#scene-dialog').close();
          if (state.lan && window.sglRoom?.code) throw new Error('联机专用窗口不能切换到其他场景。');
          if (experiment) throw new Error('独立实验页面已固定场景，不能在本页切换。');
          if (state.sceneChoice === 'cert') { setScene('cert'); await connect(); await probeCertificate(); }
          else await quickStart(state.sceneChoice); break;
        case 'run-certificate': if (!state.connected) await connect(); await probeCertificate(); break;
        case 'ready-player': await request(buildCommand('SetReady', { ready: !me().ready, lobby_generation: state.snapshot.lobby_generation })); break;
        case 'start-battle': await request(buildCommand('StartBattle', { lobby_generation: state.snapshot.lobby_generation })); break;
        case 'copy-room': {
          const code = state.lan && window.sglRoom?.code;
          await navigator.clipboard.writeText(code || state.snapshot.room_id);
          notice(code ? '已复制房间码。' : '已复制完整房间 ID。', 'success'); break;
        }
        case 'invite-peer': {
          const code = state.lan && window.sglRoom?.code;
          const invitation = code || new URL('/?room=' + encodeURIComponent(state.snapshot.room_id), location.origin).href;
          if (state.lan) {
            $('#lan-invite').value = invitation;
            $('#lan-copy').textContent = code ? '复制房间码' : '复制链接';
            $('#lan-dialog').showModal();
            $('#lan-invite').select();
          } else {
            window.open(invitation, '_blank', 'noopener');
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
          disconnect(); state.snapshot = null; state.selected = null; state.lastPlay = null; renderGame(); notice(enteredDedicatedRoom ? '已离开。请关闭本窗口结束本次联机，换房时重新打开联机入口。' : '已离开。你可以重新开始或加入新的房间。'); break;
        case 'retry-command': if (state.uncertain) { const command = state.uncertain; await request(command, { trace: '查询原请求裁决' }); } break;
        case 'export-events': exportEvents(state, transportName, chatController.getEvents(), session.canChat()); break;
      }
    });
  });
  // The custom guide overlay is not a native <dialog>; when it is open, its
  // Escape handler closes the guide first and must keep the selected card.
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || document.querySelector('dialog[open], #guide-overlay:not([hidden])')) return;
    state.selected = null; state.target = null; renderControls();
  });
  window.addEventListener('pagehide', disconnect);
}
