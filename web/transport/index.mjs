import { openWebTransport, transportName } from './webtransport.mjs';
import { openWebSocket, transportName as socketName } from './websocket.mjs';

// Selection is explicit. Connection failures never select another protocol.
export function selectTransport(mode = 'quic') {
  if (mode === 'quic') return { openTransport: openWebTransport, transportName };
  if (mode === 'ws') return { openTransport: openWebSocket, transportName: socketName };
  throw new Error('未知传输模式。');
}
