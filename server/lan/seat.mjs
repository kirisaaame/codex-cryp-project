import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { parseIssuer, requestSeat } from './browser.mjs';
import { promisify } from 'node:util';
import { createApp } from '../index.mjs';
import { selectAddress } from './access.mjs';
import { createIdentity } from './identity.mjs';
import { advertise, discover, encodeRoom } from './discovery.mjs';

const derive = promisify(scrypt);
const validPassword = x => typeof x === 'string' && Buffer.byteLength(x) <= 128 &&
  (x === '' || (x.trim().length > 0 && !/[\x00-\x1f\x7f]/u.test(x)));
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function readBody(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error('INVALID');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Shared authentication only. The owning transport reserves its own seat.
export async function createSeatClaim(password, { currentCode, availability, reserve, mode }) {
  if (!validPassword(password)) throw new Error('PASSWORD_FORMAT');
  const salt = randomBytes(16);
  const verifier = password === '' ? null : await derive(password, salt, 32);
  password = undefined;
  let checking = false;
  const failures = [];
  return async (req, res) => {
    function send(status, error, extra) {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error, ...extra }));
    }
    if (req.headers['content-type'] !== 'application/json' || !(Number(req.headers['content-length']) <= 1024)) {
      return send(400, 'INVALID');
    }
    const peer = req.socket.remoteAddress;
    req.setTimeout(4000, () => req.destroy());
    let body;
    try { body = await readBody(req, 1024); } catch { return send(400, 'INVALID'); }
    if (!equal(body?.code, currentCode())) return send(403, 'INVALID_CODE');
    // A wrong launcher must not consume the other mode's 45-second reservation.
    if (body.mode !== mode) return send(409, 'CHAT_MODE');
    if (!validPassword(body.password)) return send(400, 'PASSWORD_FORMAT');
    const state = availability();
    if (state) return send(409, state);
    if (verifier && !body.password) return send(401, 'NEED_PASSWORD');
    if (checking) return send(409, 'RESERVED');
    while (failures.length && failures[0] <= Date.now() - 30000) failures.shift();
    if (failures.length >= 5) return send(429, 'RATE_LIMIT');
    checking = true;
    try {
      if (verifier && !timingSafeEqual(await derive(body.password, salt, 32), verifier)) {
        failures.push(Date.now());
        return send(403, 'WRONG_PASSWORD');
      }
      const changed = availability();
      if (changed) return send(409, changed);
      if (res.destroyed) return;
      send(200, null, reserve(peer, res));
    } catch { send(500, 'UNAVAILABLE'); }
    finally { checking = false; }
  };
}

// Exactly one guest reservation per dedicated game. The host cookie never leaves this machine.
export async function makeGate(password) {
  let active, pending;
  function availability() {
    const room = active?.getRoom();
    if (!room || !room.players[0]?.connected || room.phase === 'Closed') return 'CLOSED';
    if (room.phase !== 'Waiting') return 'STARTED';
    if (room.players.length >= 2) return 'FULL';
    if (pending && pending.until > Date.now()) return 'RESERVED';
    return null;
  }
  return {
    publish(code, getRoom) { active = { code, getRoom }; },
    revoke() { active = pending = null; },
    accept(token, peer, upgrade) {
      if (!pending || !active || peer !== pending.peer || !equal(token, pending.token)) return false;
      const room = active.getRoom();
      if (!room || !room.players[0]?.connected) return false;
      if (pending.until <= Date.now() && room.players.length < 2) return false;
      if (upgrade) {
        if (pending.used || room.phase !== 'Waiting' || room.players.length !== 1) return false;
        pending.used = true;
      }
      return true;
    },
    claim: await createSeatClaim(password, {
      currentCode: () => active?.code,
      availability,
      reserve(peer) {
        pending = { token: randomBytes(32).toString('hex'), until: Date.now() + 45000, used: false, peer };
        return { token: pending.token, room: active.getRoom().room_id };
      },
    }),
  };
}

export async function hostRoom(address, password = '', port = 3443) {
  const lan = selectAddress(address);
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) throw new Error('PORT');
  const gate = await makeGate(password);
  const { ca, tlsConfig } = createIdentity(lan.address);
  const token = randomBytes(32).toString('hex');
  const app = await createApp({ port, tlsConfig, lab: false, lan: { address: lan.address, token, gate } });
  const code = encodeRoom(lan.address, app.server.address().port);
  let stop, closed = false;
  try { stop = await advertise(code, lan, ca); }
  catch (err) { await app.close(); throw err; }
  return {
    code, host: { version: 1, url: app.url, ca, token },
    publish() {
      const rooms = [...app.game.rooms.values()];
      if (closed || rooms.length !== 1 || rooms[0].players.length !== 1) throw new Error('CLOSED');
      const id = rooms[0].room_id;
      gate.publish(code, () => app.game.rooms.get(id));
    },
    async close() {
      if (closed) return;
      closed = true;
      gate.revoke(); stop();
      await app.close();
    },
  };
}

// The password prompt and each manual retry share one launcher. Never hand
// the password to a different issuer for the same code, even after a failure.
export function createRoomJoiner(mode) {
  let last;
  return async (code, password = '', timeout) => {
    if (!validPassword(password)) throw new Error('PASSWORD_FORMAT');
    const { address, port, ca } = await discover(code, timeout);
    let issuer;
    try { issuer = parseIssuer(ca); }
    catch { throw new Error('IDENTITY'); }
    if (issuer.trim() !== ca.trim().replaceAll('\r\n', '\n') ||
        (last?.code === code && last.issuer !== issuer)) throw new Error('IDENTITY');
    last = { code, issuer };
    return claimSeat('https://' + address + ':' + port, issuer, code, password, mode);
  };
}

// Standalone checks have no shared launcher state.
export function joinRoom(code, password, timeout) {
  return createRoomJoiner()(code, password, timeout);
}

async function claimSeat(url, ca, code, password, mode) {
  let data;
  try { data = await requestSeat(url, ca, code, password, mode); }
  catch { throw new Error('IDENTITY'); }
  if (data.error) throw new Error(data.error);
  if (!/^[0-9a-f-]{36}$/.test(data.room) || !/^[0-9a-f]{64}$/.test(data.token)) throw new Error('INVALID');
  const invite = { version: 1, url, ca, token: data.token };
  if (data.mode === 'lan-chat') invite.mode = data.mode;
  return { room: data.room, invite };
}
