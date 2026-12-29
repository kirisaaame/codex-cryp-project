// Node owns HTTPS, credentials and discovery. Only the Rust child owns the room.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { cookieName, sameNetwork, selectAddress } from './access.mjs';
import { RESERVATION_MS } from './admission.mjs';
import { createSeatClaim } from './seat.mjs';
import { advertise, encodeRoom } from './discovery.mjs';
import { createLanChatIdentity } from './identity.mjs';
import { startLanChatChild } from './chat-child.mjs';
import { requestPath, serveAsset } from '../assets.mjs';

const token = () => randomBytes(32).toString('hex');
const deny = res => res.writeHead(403).end();
const finish = (slot, res) => {
  res.once('close', () => { if (!res.writableFinished) slot.cancel(); });
};

// Caller supplies the trusted listener coordinates, never fields from a request.
// The same handler is exercised with a real TLS listener on loopback in tests.
export async function createChatEntry({ origin, peerAllowed, hostPeer, code, password, child, onHostLost = () => {} }) {
  const endpoint = new URL(origin);
  if (endpoint.protocol !== 'https:' || endpoint.origin !== origin) throw new Error('ORIGIN');
  const target = 'https://' + endpoint.hostname + ':' + child.port;
  let active = true, advertised = false, guest;
  function bind(peer, handle, owner = false) {
    const slot = { peer, token: token(), used: false, joined: false, handle,
      cancel() {
        if (slot.joined || slot.cancelled) return;
        slot.cancelled = true;
        clearTimeout(slot.timer);
        handle.cancel();
        if (owner && active) onHostLost();
      },
    };
    slot.timer = setTimeout(slot.cancel, RESERVATION_MS);
    slot.timer.unref();
    return slot;
  }
  const claim = await createSeatClaim(password, {
    mode: 'lan-chat',
    currentCode: () => active && advertised ? code : undefined,
    availability() {
      if (!active || !advertised || !child.publishedRoom()) return 'CLOSED';
      if (guest && !guest.cancelled) return 'RESERVED';
      return null;
    },
    reserve(peer, res) {
      const room = child.publishedRoom();
      if (!room || !active || !advertised) throw new Error('CLOSED');
      guest = bind(peer, child.reserveGuest());
      finish(guest, res);
      return { token: guest.token, room, mode: 'lan-chat' };
    },
  });
  const host = bind(hostPeer, child.reserveHost(), true);

  function session(req) {
    const values = (req.headers.cookie ?? '').split(';').map(v => v.trim()).filter(v => v.startsWith(cookieName + '='));
    if (values.length !== 1) return;
    const value = values[0].slice(cookieName.length + 1);
    if (!/^[a-f0-9]{64}$/.test(value)) return;
    return [host, guest].find(s => s && !s.cancelled && s.peer === req.socket.remoteAddress &&
      timingSafeEqual(Buffer.from(value), Buffer.from(s.token)));
  }

  async function serve(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "connect-src 'self' " + target + "; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (!active || !req.socket.encrypted || req.headers.host !== endpoint.host ||
        !peerAllowed(req.socket.remoteAddress) || req.headers.upgrade ||
        (req.headers.origin !== undefined && req.headers.origin !== origin)) return deny(res);
    if (req.method === 'POST') {
      if (req.headers.origin !== origin) return deny(res);
      if (req.url === '/api/lan/seat') return claim(req, res);
      if (req.url !== '/api/lan/ticket' || req.headers['transfer-encoding'] !== undefined ||
          (req.headers['content-length'] ?? '0') !== '0') return deny(res);
      const slot = session(req);
      if (!slot || slot.used || slot.joined) return deny(res);
      slot.used = true;
      finish(slot, res);
      let bytes;
      try {
        bytes = await slot.handle.takeTicket();
        if (!active || slot.cancelled || res.destroyed || !(bytes instanceof Uint8Array) ||
            bytes.length !== 32) throw new Error('UNAVAILABLE');
        const erase = () => bytes.fill(0);
        res.once('close', erase);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 32 });
        res.end(bytes, erase);
      } catch {
        if (bytes instanceof Uint8Array) bytes.fill(0);
        slot.cancel();
        if (!res.destroyed && !res.headersSent) deny(res);
        else res.destroy();
      }
      return;
    }
    const slot = session(req);
    if (!slot || !['GET', 'HEAD'].includes(req.method)) return deny(res);
    if (req.url === '/api/health') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        status: 'ok', mode: 'lan-chat', transport: 'webtransport_quic', chat: true,
        role: slot === host ? 'create' : 'join',
      }));
    }
    const path = requestPath(req, res);
    if (!path) return;
    if (path.startsWith('/api/')) return deny(res);
    // Select transport at the server boundary, never from a query parameter.
    // Only this new listener maps the shared entry URL to the LAN adapter.
    if (path === '/transport/index.mjs') {
      const module = await readFile(new URL('./chat-transport.mjs', import.meta.url));
      return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(module);
    }
    return serveAsset(req, res, path);
  }
  return {
    hostToken: host.token,
    handle(req, res) {
      serve(req, res).catch(() => { if (!res.headersSent) deny(res); else res.destroy(); });
    },
    joined(seat) {
      const slot = seat === 1 ? host : seat === 2 ? guest : null;
      if (!active || !slot?.used || slot.cancelled || slot.joined) throw new Error('INVALID_SEAT');
      clearTimeout(slot.timer);
      slot.joined = true;
      advertised = seat === 1;
    },
    close() {
      active = advertised = false;
      host.cancel();
      guest?.cancel();
    },
  };
}

// Explicit opt-in only. The launcher authorizes this run before opening a browser.
// A failed start must never switch to the ordinary WebSocket server.
export async function hostChatRoom(address, password, prepare) {
  if (typeof prepare !== 'function') throw new Error('PREPARE_REQUIRED');
  const lan = selectAddress(address);
  const identity = createLanChatIdentity(lan.address);
  const origin = 'https://' + lan.address + ':3443';
  const code = encodeRoom(lan.address, 3443);
  const ready = Promise.withResolvers();
  ready.promise.catch(() => {});
  let child, entry, release, stopDiscovery, stopping, discoverable = false;
  let closed = false, starting = true;
  const server = createServer({ ...identity.tlsConfig, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' },
    (req, res) => entry && !closed ? entry.handle(req, res) : deny(res));

  async function cleanup() {
    closed = true;
    ready.reject(new Error('CLOSED'));
    entry?.close();
    const stopWeb = new Promise(resolve => {
      server.close(err => resolve(!err || err.code === 'ERR_SERVER_NOT_RUNNING'));
      server.closeAllConnections();
    });
    const results = await Promise.allSettled([
      Promise.resolve().then(() => stopDiscovery?.()), child?.close(), stopWeb,
      Promise.resolve().then(() => release?.()),
    ]);
    if (!results[2].value || results.some(r => r.status === 'rejected')) throw new Error('CLEANUP_FAILED');
  }
  const close = () => stopping ??= cleanup();
  // A resource may finish starting after an earlier resource failed. The
  // startup catch owns cleanup until all handles are known.
  const fail = () => {
    if (closed) return;
    closed = true;
    if (!starting) close().catch(() => {});
  };
  function onJoined({ seat }) {
    entry.joined(seat);
    discoverable = seat === 1;
    if (discoverable) ready.resolve();
  }
  try {
    server.listen(3443, lan.address);
    await once(server, 'listening');
    server.on('error', fail);
    child = await startLanChatChild({ address: lan.address, ca: identity.ca,
      quic: identity.quic, onJoined, onDeparted: fail });
    child.exited.then(fail);
    if (closed) throw new Error('CLOSED');
    // Reserve UDP before requesting any rules. Respond only after Rust
    // has confirmed seat 1. Keep the socket idle once the room is full.
    stopDiscovery = await advertise(code, lan, identity.ca,
      () => !closed && discoverable && Boolean(child.publishedRoom()), fail);
    if (closed) throw new Error('CLOSED');
    release = await prepare({ address: lan.address, nodePid: process.pid, rustPid: child.pid,
      pagePort: 3443, quicPort: child.port, onLost: fail });
    if (typeof release !== 'function' || closed) throw new Error('UNAVAILABLE');
    entry = await createChatEntry({ origin, peerAllowed: peer => sameNetwork(peer, lan),
      hostPeer: lan.address, code, password, child, onHostLost: fail });
    if (closed) throw new Error('CLOSED');
    starting = false;
    return {
      // Only the local launcher gets this value. Discovery and the share
      // dialog both wait for the authoritative seat 1 acknowledgement.
      code,
      host: { version: 1, mode: 'lan-chat', url: origin, ca: identity.ca, token: entry.hostToken },
      async publishedCode() {
        await ready.promise;
        if (!child.publishedRoom() || closed) throw new Error('CLOSED');
        return code;
      },
      exited: child.exited, close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
