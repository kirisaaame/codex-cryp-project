const secure = location.protocol === 'https:';
export const transportName = secure ? 'wss' : 'ws_unencrypted';

// The game session deals with complete JSON messages, never socket events or frames.
export function openWebSocket({ onText, onClose }) {
  const socket = new WebSocket(`${secure ? 'wss' : 'ws'}://${location.host}/socket`);
  const ready = new Promise((resolve, reject) => {
    const fail = () => reject(new Error('无法连接游戏服务，请确认服务仍在运行。局域网玩家请核对本次邀请。'));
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
