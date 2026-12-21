import { $, hydrateIcons, notice } from './ui.mjs';
import { applySettings, settingsError } from './settings.mjs';
import { renderGame } from '/game/view.mjs';
import { initGame } from '/game/controller.mjs';
import { resetPlayer } from '/visualization/player.mjs';
import { transportName } from '/transport/websocket.mjs';

initGame();
applySettings();
hydrateIcons();
renderGame();
resetPlayer();
if (settingsError) notice('浏览器设置无法读取，已使用内存默认值。可在设置中恢复保存。', 'error');
if (transportName === 'wss') {
  $('#transport-tag').innerHTML = '<i></i> 本机 WSS · TLS';
  $('#transport-explanation').textContent = '当前使用浏览器验证的 HTTPS / WSS。密码学内部步骤仍为教学示意；浏览器没有提供实际套件/密钥交换组信息。';
}
fetch('/api/health').then(r => r.json()).then(h => { if (!h.tls_lab) notice('TLS 探针未启用，其他游戏功能仍可使用。'); }).catch(() => notice('无法访问本机服务端。请用 npm start 启动并通过页面地址访问。', 'error'));
const invitedRoom = new URLSearchParams(location.search).get('room');
if (invitedRoom) { $('#room-id-input').value = invitedRoom; $('#room-form').elements.mode.value = 'join'; $('#room-id-field').hidden = false; $('#player-name').value = '旅人二'; $('#room-dialog').showModal(); }
