import { $, hydrateIcons, notice } from './ui.mjs';
import { applySettings, settingsError } from './settings.mjs';
import { renderGame } from '/game/view.mjs';
import { initGame } from '/game/controller.mjs';
import { resetPlayer } from '/visualization/player.mjs';
import { transportName } from '/transport/websocket.mjs';
import { setConnectionMode } from '/visualization/connection.mjs';

initGame();
applySettings();
hydrateIcons();
renderGame();
resetPlayer();
if (settingsError) notice('浏览器设置无法读取，已使用内存默认值。可在设置中恢复保存。', 'error');
if (transportName === 'wss') {
  $('#transport-tag').innerHTML = '<i></i> 本机 WSS · TLS';
}
fetch('/api/health').then(r => r.json()).then(h => {
  if (h.mode === 'lan') {
    setConnectionMode('lan');
    $('#transport-tag').innerHTML = '<i></i> 局域网 WSS · TLS 1.3';
  }
  if (!h.tls_lab) notice('TLS 探针未启用，其他游戏功能仍可使用。');
}).catch(() => notice('无法访问本机服务端。请用 npm start 启动并通过页面地址访问。', 'error'));
const invitedRoom = new URLSearchParams(location.search).get('room');
if (invitedRoom) { $('#room-id-input').value = invitedRoom; $('#room-form').elements.mode.value = 'join'; $('#room-id-field').hidden = false; $('#player-name').value = '旅人二'; $('#room-dialog').showModal(); }
