import { openWebTransport, transportName } from './webtransport.mjs';
import { openWebSocket, transportName as socketName } from './websocket.mjs';

// Selection is explicit. Connection failures never select another protocol.
export function selectTransport(mode = 'quic') {
  if (mode === 'quic') return { openTransport: openWebTransport, transportName };
  if (mode === 'ws') return { openTransport: openWebSocket, transportName: socketName };
  throw new Error('未知传输模式。');
}

// Shared entry selection for both the game controller and the page bootstrap.
// The static HTTPS entry (serveStatic) is served only at localhost:3000 and has
// no Node /api/health or /socket, so it is the QUIC entry. The Node app binds
// 127.0.0.1 (local WS/WSS) or the selected adapter (invited LAN WSS), so every
// other origin stays on the explicit WS/WSS control.
export function entryMode() {
  return location.protocol === 'https:' && location.hostname === 'localhost' ? 'quic' : 'ws';
}
