import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createLanAdmission, RESERVATION_MS } from '../server/lan/admission.mjs';

const sample = () => new Uint8Array(32).fill(7); // Fixture only. Real tickets come from Rust.
function setup(provider = sample) {
  let elapsed = 0;
  const calls = [], instance = randomUUID(), room = randomUUID();
  const gate = createLanAdmission({
    instance, now: () => elapsed,
    issue(request, signal) {
      calls.push({ request, signal });
      return provider(request, signal);
    },
  });
  function receipt(index, override) {
    const { request: r } = calls[index];
    return { type: 'joined', server_instance_id: instance, reservation_id: r.reservation_id,
      seat: r.seat, room_id: room, ...override };
  }
  return { gate, calls, instance, room, receipt, tick(ms) { elapsed += ms; } };
}

test('host must create before discovery, guest must join that exact Rust room', async () => {
  const { gate, calls, instance, room, receipt } = setup();
  assert.equal(gate.publishedRoom(), null);
  assert.throws(gate.reserveGuest, /PHASE/);
  const host = gate.reserveHost();
  assert.throws(gate.reserveHost, /RESERVED/);
  assert.equal((await host.takeTicket()).length, 32);
  assert.deepEqual(calls[0].request, {
    server_instance_id: instance, reservation_id: calls[0].request.reservation_id,
    seat: 1, mode: 'create', target_room_id: null, ttl_ms: 45000,
  });
  assert.equal(gate.publishedRoom(), null);
  for (const bad of [{ type: 'denied' }, { server_instance_id: randomUUID() },
    { room_id: 'invalid' }, { seat: 2 }, { reservation_id: randomUUID() }]) {
    assert.equal(gate.joined(receipt(0, bad)), false);
  }
  assert.equal(gate.joined(receipt(0)), true);
  assert.equal(gate.publishedRoom(), room);
  assert.throws(gate.reserveHost, /PHASE/);
  const guest = gate.reserveGuest();
  assert.throws(gate.reserveGuest, /RESERVED/);
  await guest.takeTicket();
  assert.equal(calls[1].request.mode, 'join');
  assert.equal(calls[1].request.target_room_id, room);
  assert.equal(calls[1].request.seat, 2);
  assert.equal(gate.joined(receipt(0)), false);
  assert.equal(gate.joined(receipt(1, { room_id: randomUUID() })), false);
  assert.equal(gate.joined(receipt(1)), true);
  assert.equal(gate.joined(receipt(1)), false);
  assert.equal(gate.publishedRoom(), null);
  assert.throws(gate.reserveGuest, /FULL/);
  gate.close();
});

test('concurrent redemptions issue once, expiry never refreshes the reservation', async () => {
  const { gate, calls, receipt, tick } = setup();
  const handle = gate.reserveHost();
  tick(RESERVATION_MS - 1);
  const first = handle.takeTicket();
  await assert.rejects(handle.takeTicket(), /UNAVAILABLE/);
  await first;
  await assert.rejects(handle.takeTicket(), /UNAVAILABLE/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.ttl_ms, 1);
  tick(1);
  assert.equal(gate.joined(receipt(0)), false);
  assert.ok(calls[0].signal.aborted);
  const next = gate.reserveHost();
  await next.takeTicket();
  handle.cancel();
  assert.equal(calls[1].signal.aborted, false);
  assert.equal(gate.joined(receipt(0)), false);
  assert.equal(gate.joined(receipt(1)), true);
  gate.close();
});

test('cancellation rejects a pending issue even if the pipe ignores abort, wiping late bytes', async () => {
  const delayed = Promise.withResolvers();
  const { gate, calls, receipt } = setup(() => delayed.promise);
  const handle = gate.reserveHost();
  const take = handle.takeTicket();
  assert.equal(gate.joined(receipt(0)), false);
  handle.cancel();
  await assert.rejects(take, /UNAVAILABLE/);
  assert.equal(calls[0].signal.aborted, true);
  const stale = sample();
  delayed.resolve(stale);
  await delayed.promise;
  assert.ok(stale.every(b => b === 0));
  assert.equal(gate.joined(receipt(0)), false);
  gate.close();
});

test('closing a launcher revokes the active guest and rejects stale results on restart', async () => {
  const { gate, calls, receipt } = setup();
  await gate.reserveHost().takeTicket();
  gate.joined(receipt(0));
  const guest = gate.reserveGuest();
  await guest.takeTicket();
  gate.close();
  gate.close();
  assert.ok(calls[1].signal.aborted);
  assert.equal(gate.publishedRoom(), null);
  assert.throws(gate.reserveHost, /CLOSED/);
  assert.equal(gate.joined(receipt(1)), false);
  const restart = setup();
  await restart.gate.reserveHost().takeTicket();
  assert.equal(restart.gate.joined(receipt(0)), false);
  assert.equal(restart.gate.publishedRoom(), null);
  restart.gate.close();
});

test('failed IPC, invalid bytes and late issue never publish or leak secrets into errors', async () => {
  for (const provider of [() => { throw new Error('fixture-secret'); },
    () => Promise.reject(new Error('fixture-secret')), () => 'fixture-secret',
    () => new Uint8Array(31), () => new Uint8Array(33)]) {
    const { gate, calls } = setup(provider);
    const handle = gate.reserveHost();
    await assert.rejects(handle.takeTicket(), { message: 'UNAVAILABLE' });
    assert.equal(JSON.stringify(handle), '{}');
    assert.ok(calls[0].signal.aborted);
    assert.equal(gate.publishedRoom(), null);
    gate.reserveHost().cancel();
    gate.close();
  }
  const { gate, tick, calls } = setup();
  const pending = gate.reserveHost().takeTicket();
  tick(RESERVATION_MS);
  await assert.rejects(pending, /UNAVAILABLE/);
  assert.ok(calls[0].signal.aborted);
  gate.close();
});
