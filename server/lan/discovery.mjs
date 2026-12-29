import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { addresses, sameNetwork } from './access.mjs';

// The code is private. Unicast only to the selected LAN address, never scan the subnet.
// The first six bytes locate the room. The last sixteen are independent random bytes.
export function encodeRoom(address, port) {
  const endpoint = Buffer.alloc(6);
  endpoint.set(address.split('.').map(Number));
  endpoint.writeUInt16BE(port, 4);
  return Buffer.concat([endpoint, randomBytes(16)]).toString('base64url');
}

export function decodeRoom(code, interfaces = addresses()) {
  if (typeof code !== 'string' || !/^[\w-]{30}$/.test(code)) throw new Error('INVALID_CODE');
  const raw = Buffer.from(code, 'base64url');
  const address = raw.subarray(0, 4).join('.'), port = raw.readUInt16BE(4);
  if (raw.toString('base64url') !== code || port < 1024) throw new Error('INVALID_CODE');
  const candidates = interfaces.filter(entry => sameNetwork(address, entry));
  if (!candidates.length) throw new Error('NOT_LOCAL');
  if (candidates.length !== 1) throw new Error('AMBIGUOUS_NETWORK');
  return { address, port, local: candidates[0].address, key: raw.subarray(6) };
}

// UDP carries only a random challenge, a public issuer and HMACs. Authenticate
// the exact certificate before trusting it in either Node HTTPS or Firefox.
function tag(key, purpose, bytes) {
  return createHmac('sha256', key).update('sgl-lan/1/' + purpose + '\0').update(bytes).digest();
}

export async function advertise(code, lan, ca, published = () => true, onFailure = () => {}) {
  const { key, port } = decodeRoom(code, [lan]);
  const socket = createSocket('udp4');
  socket.on('message', (data, peer) => {
    if (!published() || data.length !== 48 || !sameNetwork(peer.address, lan)) return;
    const nonce = data.subarray(0, 16);
    if (!timingSafeEqual(data.subarray(16), tag(key, 'query', nonce))) return;
    const payload = Buffer.concat([nonce, Buffer.from(ca)]);
    socket.send(Buffer.concat([tag(key, 'issuer', payload), payload]), peer.port, peer.address, () => {});
  });
  try {
    socket.bind(port, lan.address);
    await once(socket, 'listening');
  } catch (e) { socket.close(); throw e; }
  socket.on('error', onFailure); // Failure to discover never falls back to unauthenticated HTTPS.
  return () => socket.close();
}

export async function discover(code, timeout = 3200) {
  const { address, port, local, key } = decodeRoom(code);
  const socket = createSocket('udp4'), nonce = randomBytes(16);
  const query = Buffer.concat([nonce, tag(key, 'query', nonce)]);
  let timer, retry;
  try {
    return await new Promise((resolve, reject) => {
      const fail = () => reject(new Error('UNREACHABLE'));
      timer = setTimeout(fail, timeout);
      socket.on('error', fail);
      socket.on('message', (data, peer) => {
        if (peer.address !== address || peer.port !== port || data.length < 49 || data.length > 1400) return;
        if (!nonce.equals(data.subarray(32, 48))) return;
        if (!timingSafeEqual(data.subarray(0, 32), tag(key, 'issuer', data.subarray(32)))) {
          reject(new Error('IDENTITY')); return;
        }
        resolve({ address, port, local, ca: data.subarray(48).toString('utf8') });
      });
      socket.bind(0, local, () => {
        const send = () => socket.send(query, port, address, err => { if (err) fail(); });
        send();
        retry = setTimeout(send, Math.floor(timeout / 2));
      });
    });
  } finally {
    clearTimeout(timer); clearTimeout(retry); socket.close();
  }
}
