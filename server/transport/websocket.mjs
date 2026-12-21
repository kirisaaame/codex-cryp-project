import { WebSocketServer, WebSocket } from 'ws';

// This adapter owns socket limits, timeouts and disconnection. GameService owns each room.
export function attachWebSocket(server, game, secure) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const expectedOrigin = `${secure ? 'https' : 'http'}://${req.headers.host}`;
    if (req.url !== '/socket' || !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host ?? '')
      || (req.headers.origin && req.headers.origin !== expectedOrigin)
      || wss.clients.size >= 32) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });
  wss.on('connection', ws => {
    const client = game.register(msg => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const body = JSON.stringify(msg);
      if (Buffer.byteLength(body) > 65536 || ws.bufferedAmount > 1024 * 1024) { ws.close(1008, 'Output limit'); return; }
      ws.send(body);
    }, () => ws.close(1000, 'Session ended'));
    let alive = true;
    const deadline = setTimeout(() => { if (!client.hello) ws.close(1008, 'Hello timeout'); }, 5000); deadline.unref();
    const joinDeadline = setTimeout(() => { if (!client.roomId && !client.probing) ws.close(1000, 'Idle lobby'); }, 120000); joinDeadline.unref();
    const heartbeat = setInterval(() => { if (!alive) ws.terminate(); else { alive = false; ws.ping(); } }, 15000); heartbeat.unref();
    ws.on('pong', () => { alive = true; });
    ws.on('message', (bytes, binary) => {
      if (binary) { game.protocolError(client, null, 'MALFORMED_MESSAGE', 'decode', true); return; }
      game.receive(client, bytes.toString('utf8'));
    });
    ws.on('error', () => {});
    ws.on('close', () => { clearTimeout(deadline); clearTimeout(joinDeadline); clearInterval(heartbeat); game.disconnect(client); });
  });
  return function closeWebSocket() {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  };
}
