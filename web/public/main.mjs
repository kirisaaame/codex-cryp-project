import { $, hydrateIcons, notice } from './ui.mjs';
import { applySettings, settingsError } from './settings.mjs';
import { renderGame, state } from '/game/view.mjs';
import { initGame } from '/game/controller.mjs';
import { resetPlayer } from '/visualization/player.mjs';
import { selectTransport, entryMode } from '/transport/index.mjs';
import { setConnectionMode } from '/visualization/connection.mjs';
import { experiment } from '/game/experiment.mjs';
import { initRedesign } from '/redesign.mjs';

// Shared entry selection: static HTTPS -> QUIC, Node WS/WSS -> explicit control.
const { transportName } = selectTransport(entryMode());

initGame();
applySettings();
hydrateIcons();
initRedesign();
renderGame();
resetPlayer();
if (settingsError) notice('浏览器设置无法读取，已使用内存默认值。可在设置中恢复保存。', 'error');
if (transportName === 'webtransport_quic') {
  // Static HTTPS entry: QUIC only. No /api/health, /socket or Node cert probe.
  $('#transport-tag').innerHTML = '<i></i> 本机 QUIC';
} else {
  if (transportName === 'wss') $('#transport-tag').innerHTML = '<i></i> 本机 WSS · TLS';
  // Node WS/WSS server keeps LAN/TLS-lab detection through /api/health.
  fetch('/api/health').then(r => r.json()).then(h => {
    if (h.mode === 'lan') {
      state.lan = true;
      setConnectionMode('lan');
      $('#transport-tag').innerHTML = '<i></i> 局域网 WSS · TLS 1.3';
      $('.game-footer span:last-child').textContent = '局域网联机 / 每房间 2 人';
      $('.local-note span').innerHTML = '局域网实验<small>点击右侧节点查看通信过程</small>';
      $('#room-form p').textContent = '房主创建房间并分享邀请。队友选择加入房间，粘贴链接或完整房间 ID。';
      $('#room-id-input').placeholder = '粘贴邀请链接或完整房间 ID';
    }
    if (!h.tls_lab) notice('TLS 探针未启用，其他游戏功能仍可使用。');
  }).catch(() => notice('无法访问游戏服务，请检查服务地址和连接。', 'error'));
}
const invitedRoom = new URLSearchParams(location.search).get('room');
if (invitedRoom && !experiment?.fixed) { $('#room-id-input').value = invitedRoom; $('#room-form').elements.mode.value = 'join'; $('#room-id-field').hidden = false; $('#player-name').value = '旅人二'; $('#room-dialog').showModal(); }
