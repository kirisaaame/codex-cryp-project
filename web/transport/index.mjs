import { openWebTransport, transportName } from './webtransport.mjs';
import { openWebSocket, transportName as socketName } from './websocket.mjs';

// Selection is explicit. Connection failures never select another protocol.
export function selectTransport(mode = 'quic') {
  if (mode === 'quic') return { openTransport: openWebTransport, transportName };
  if (mode === 'ws') return { openTransport: openWebSocket, transportName: socketName };
  throw new Error('未知传输模式。');
}

// Shared entry selection for both the game controller and the page bootstrap.
// The static HTTPS entry (serveStatic) and the Node TLS app (`npm start` with
// SGL_TLS_CERT/KEY) both serve the page at https://localhost:3000 with the same
// certificate and trust chain, so protocol/hostname cannot tell them apart.
// They differ only in the Content-Security-Policy the server sends with the
// page: the static entry uses `default-src 'self'` (no style-src, so inline
// styles are rejected), while the Node app sets `style-src 'self'
// 'unsafe-inline'`. Probing an inline style therefore identifies the supplying
// server without touching /api/health, /socket or the QUIC endpoint.
export function entryMode() {
  if (location.protocol !== 'https:' || location.hostname !== 'localhost') return 'ws';
  const probe = document.createElement('div');
  probe.setAttribute('style', '--sgl-entry: 1');
  document.documentElement.appendChild(probe);
  const inlineAllowed = getComputedStyle(probe).getPropertyValue('--sgl-entry').trim() === '1';
  probe.remove();
  // Static HTTPS (no inline styles) -> QUIC; Node TLS (inline allowed) -> WS/WSS.
  return inlineAllowed ? 'ws' : 'quic';
}
