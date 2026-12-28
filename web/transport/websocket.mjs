const secure = location.protocol === 'https:';
export const transportName = secure ? 'wss' : 'ws_unencrypted';

// The game session deals with complete JSON messages, never socket events or frames.
export function openWebSocket({ onText, onClose, onStatus = () => {} }) {
  const socket = new WebSocket(`${secure ? 'wss' : 'ws'}://${location.host}/socket`);
  const ready = new Promise((resolve, reject) => {
    let failed = false;
    // A refused or failed WS/WSS upgrade is an explicit connection failure, so it
    // reports transport_error to the session; reasonless browser failures stay unknown.
    const fail = () => {
      if (failed) return;
      failed = true;
      onStatus({ source: 'client_runtime', mode: transportName, state: 'failed', reason: '握手被拒绝。', code: 'transport_error' });
      reject(new Error('无法连接游戏服务，请确认服务仍在运行。局域网玩家请核对本次邀请。'));
    };
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', fail, { once: true });
    socket.addEventListener('close', fail, { once: true });
  });
  socket.addEventListener('message', event => onText(event.data));
  socket.addEventListener('close', onClose, { once: true });
  return {
    ready,
    send(text) {
      if (socket.readyState !== WebSocket.OPEN) throw new Error('连接未建立，请重新开始。');
      socket.send(text);
    },
    close() { socket.close(); },
  };
}
