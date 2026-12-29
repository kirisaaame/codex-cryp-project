import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { allowRequest, cookieName } from '../server/lan/access.mjs';
import { encodeRoom, decodeRoom } from '../server/lan/discovery.mjs';
import { makeGate } from '../server/lan/seat.mjs';

const lan = { address: '192.168.8.5', netmask: '255.255.255.0' };
const other = '192.168.8.6';
const code = encodeRoom(lan.address, 3443);

test('room code locates only a private same-subnet endpoint and is unique per host', () => {
  assert.match(code, /^[a-zA-Z0-9_-]{30}$/);
  assert.notEqual(code, encodeRoom(lan.address, 3443));
  const { address, port, key } = decodeRoom(code, [lan]);
  assert.equal(address, lan.address); assert.equal(port, 3443); assert.equal(key.length, 16);
  for (const bad of ['', 'a'.repeat(36), code + 'a', '/' + code.slice(1), encodeRoom(lan.address, 80)]) {
    assert.throws(() => decodeRoom(bad, [lan]), /INVALID_CODE/);
  }
  assert.throws(() => decodeRoom(code, [{ ...lan, address: '192.168.7.5' }]), /NOT_LOCAL/);
  const overlap = { ...lan, address: other };
  for (const choices of [[lan, overlap], [overlap, lan]]) {
    assert.throws(() => decodeRoom(code, choices), /AMBIGUOUS_NETWORK/);
  }
  assert.throws(() => decodeRoom(encodeRoom('127.0.0.1', 3443), [lan]), /NOT_LOCAL/);
});

async function fixture(password = '') {
  const gate = await makeGate(password);
  const room = { room_id: randomUUID(), phase: 'Waiting', players: [{ connected: true }] };
  gate.publish(code, () => room);
  const claim = async (password = '', id = code) => {
    const data = Buffer.from(JSON.stringify({ code: id, password }));
    const req = Readable.from([data]);
    req.socket = { remoteAddress: other };
    req.headers = { 'content-type': 'application/json', 'content-length': data.length };
    req.setTimeout = () => {};
    let result;
    await gate.claim(req, {
      writeHead(status, headers) { assert.equal(headers['Cache-Control'], 'no-store'); },
      end(x) { result = JSON.parse(x); },
    });
    return result;
  };
  return { gate, room, claim };
}

test('blank password joins immediately. Guest cookie admits one WSS upgrade only', async () => {
  const { gate, room, claim } = await fixture();
  assert.equal((await claim('', encodeRoom(lan.address, 3443))).error, 'INVALID_CODE');
  const grant = await claim();
  assert.ok(grant.token && grant.room === room.room_id);
  const access = { secure: true, lan: { ...lan, token: 'a'.repeat(64), gate } };
  const host = lan.address + ':3443';
  const request = { headers: { host, origin: 'https://' + host, cookie: cookieName + '=' + grant.token },
    socket: { localPort: 3443, remoteAddress: other } };
  assert.equal(gate.accept(grant.token, '192.168.8.7', true), false);
  assert.equal(allowRequest(request, access), true);
  assert.equal(allowRequest(request, access, true), true);
  assert.equal(allowRequest(request, access, true), false);
  gate.revoke();
  assert.equal(allowRequest(request, access), false);
  assert.equal((await claim()).error, 'INVALID_CODE');
});

test('optional password is exact. Missing and incorrect attempts issue no credentials', async () => {
  const { claim, room } = await fixture('同桌 07');
  assert.deepEqual(await claim(), { error: 'NEED_PASSWORD' });
  assert.deepEqual(await claim('同桌 07 '), { error: 'WRONG_PASSWORD' });
  assert.equal(room.players.length, 1);
  assert.equal((await claim('同桌 07')).error, null);
  await assert.rejects(makeGate('   '), /PASSWORD_FORMAT/);
  await assert.rejects(makeGate('界'.repeat(43)), /PASSWORD_FORMAT/);
});

test('failed password attempts are bounded per room', async () => {
  const { claim } = await fixture('ok');
  for (let n = 0; n < 5; n++) assert.deepEqual(await claim('no'), { error: 'WRONG_PASSWORD' });
  assert.deepEqual(await claim('ok'), { error: 'RATE_LIMIT' });
});

test('a single guest reservation survives simultaneous correct claims', async () => {
  const { claim } = await fixture('ok');
  const results = await Promise.all([claim('ok'), claim('ok')]);
  assert.equal(results.filter(x => x.error === null).length, 1);
  assert.equal(results.filter(x => x.error === 'RESERVED').length, 1);
});

test('full, started, disconnected and closed rooms do not grant another seat', async () => {
  const { claim, room } = await fixture();
  room.players.push({ connected: true });
  assert.deepEqual(await claim(), { error: 'FULL' });
  room.phase = 'PlayerPhase';
  assert.deepEqual(await claim(), { error: 'STARTED' });
  room.players[0].connected = false;
  assert.deepEqual(await claim(), { error: 'CLOSED' });
  room.phase = 'Closed';
  assert.deepEqual(await claim(), { error: 'CLOSED' });
});
