// Node side of the explicit LAN WebTransport mode only. These methods are
// launcher callbacks, never HTTP handlers. Only the Rust child owns seats.
import { randomUUID } from 'node:crypto';
import { uuidPattern } from '../../protocol/request.mjs';

export const RESERVATION_MS = 45_000;
const validId = value => typeof value === 'string' && uuidPattern.test(value);

// Issue is invoked over the private child channel. Its AbortSignal revokes
// that reservation (including a ticket already returned to the browser).
export function createLanAdmission({ instance, issue, now = () => performance.now() }) {
  if (!validId(instance) || typeof issue !== 'function') throw new Error('INVALID_BOOT');
  let pending, room = null, closed = false, full = false;

  function invalidate(slot) {
    if (pending !== slot) return;
    pending = undefined;
    clearTimeout(slot.timer);
    slot.abort.abort();
  }

  function live(slot) {
    if (!slot || pending !== slot || closed) return false;
    if (now() < slot.deadline) return true;
    invalidate(slot);
    return false;
  }

  // Only call after checking the local host session, or after the room code
  // and optional password have passed. Keep the handle on the server.
  function reserve(host) {
    live(pending);
    if (closed) throw new Error('CLOSED');
    if (full) throw new Error('FULL');
    if (host !== (room === null)) throw new Error('PHASE');
    if (pending) throw new Error('RESERVED');
    const slot = {
      id: randomUUID(), host, room, deadline: now() + RESERVATION_MS,
      abort: new AbortController(), state: 'reserved',
    };
    slot.timer = setTimeout(() => invalidate(slot), RESERVATION_MS);
    slot.timer.unref();
    pending = slot;
    return Object.freeze({
      cancel: () => invalidate(slot),
      async takeTicket() {
        if (!live(slot) || slot.state !== 'reserved') throw new Error('UNAVAILABLE');
        slot.state = 'issuing';
        let ticket;
        try {
          const ttl = Math.floor(slot.deadline - now());
          if (ttl <= 0 || ttl > RESERVATION_MS) throw new Error();
          const request = Object.freeze({
            server_instance_id: instance, reservation_id: slot.id, seat: host ? 1 : 2,
            mode: host ? 'create' : 'join', target_room_id: slot.room, ttl_ms: ttl,
          });
          const { signal } = slot.abort;
          ticket = await new Promise((resolve, reject) => {
            const cancel = () => reject(new Error('UNAVAILABLE'));
            signal.addEventListener('abort', cancel, { once: true });
            Promise.resolve(issue(request, signal)).then(value => {
              signal.removeEventListener('abort', cancel);
              if (signal.aborted && value instanceof Uint8Array) value.fill(0);
              resolve(value);
            }, reject);
          });
          if (!live(slot) || !(ticket instanceof Uint8Array) || ticket.byteLength !== 32) {
            throw new Error();
          }
          slot.state = 'issued';
          return ticket;
        } catch {
          if (ticket instanceof Uint8Array) ticket.fill(0);
          invalidate(slot);
          throw new Error('UNAVAILABLE');
        }
      },
    });
  }

  // Only a successful Rust JoinRoom result over the inherited channel can
  // publish the host room or confirm the second seat. Ignore stale replies.
  function joined(result) {
    const slot = pending;
    if (!live(slot) || slot.state !== 'issued' || result?.type !== 'joined' ||
        result.server_instance_id !== instance ||
        result.reservation_id !== slot.id || result.seat !== (slot.host ? 1 : 2) ||
        !validId(result.room_id) || (!slot.host && result.room_id !== slot.room)) return false;
    clearTimeout(slot.timer);
    pending = undefined;
    if (slot.host) room = result.room_id;
    else full = true;
    return true;
  }

  return Object.freeze({
    reserveHost: () => reserve(true),
    reserveGuest: () => reserve(false),
    joined,
    // Internal mapping only. Never return the room ID in discovery traffic.
    publishedRoom: () => closed || full ? null : room,
    close() {
      closed = true;
      room = null;
      if (pending) invalidate(pending);
    },
  });
}
