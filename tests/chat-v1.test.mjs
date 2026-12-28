import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  wire, plaintext, event, decodeFrame, checkOpening, checkSend, checkEnvelope, checkOpened,
} from './a-acceptance/chat-v1.mjs';

const examples = JSON.parse(readFileSync(new URL('../protocol/chat-v1.examples.json', import.meta.url)));
const record = examples.wire.accept.find(x => x.kind === 'record' && x.seq === 2);
const [confirm, text, marker] = examples.plaintext.accept;
const session = Object.freeze({
  generation: record.generation, incoming: record.direction, next: 2,
  localVerified: true, peerConfirmed: true, battle_id: marker.battle_id, round: 1,
});
const opened = content => ({ authenticated: true, content });
const decide = (content, changes) => checkOpened(record, { ...session, ...changes }, opened(content));

function framed(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(bytes.length);
  return Buffer.concat([prefix, bytes]);
}
const reject = frame => assert.throws(() => decodeFrame(frame), { message: 'BAD_FRAME' });

for (const [name, validate] of Object.entries({ wire, plaintext, event })) {
  test('chat v1: ' + name + ' positive and negative fixtures', () => {
    for (const x of examples[name].accept) {
      assert.equal(validate(x), true, JSON.stringify(validate.errors));
      if (name === 'wire') assert.deepEqual(decodeFrame(framed(JSON.stringify(x))), x);
    }
    for (const x of examples[name].reject) assert.equal(validate(x), false);
  });
}

test('chat v1: big-endian length, exact 4 KiB body and a non-zero buffer offset', () => {
  const json = JSON.stringify(record);
  const full = framed(json.padEnd(4096));
  assert.deepEqual([...full.subarray(0, 4)], [0, 0, 16, 0]);
  assert.deepEqual(decodeFrame(Buffer.concat([Buffer.alloc(3), full]).subarray(3)), record);
  reject(framed(json.padEnd(4097)));
  reject(full.subarray(1, 3));
  reject(Buffer.alloc(4));
  reject(full.subarray(0, -1));
  reject(Buffer.concat([full, framed(json)]));
  full.writeUInt32LE(4096);
  reject(full);
});

test('chat v1: strict UTF-8, JSON and canonical Base64; no parser details', () => {
  const json = JSON.stringify(record);
  for (const raw of [Buffer.from([0xc0, 0x80]), '\uFEFF' + json, '{', '{"v":1,' + json.slice(1),
    '{"\\u0076":1,' + json.slice(1), json.replace('"seq":2', '"seq":2.0'),
    JSON.stringify({ ...record, data: 'AR==' }), JSON.stringify({ ...record, data: 'AA' })]) {
    reject(framed(raw));
  }
});

test('chat v1: control, plaintext and game traffic cannot substitute for one another', () => {
  for (const x of examples.plaintext.accept) assert.equal(wire(x), false);
  for (const x of examples.wire.accept) assert.equal(plaintext(x), false);
  assert.equal(wire({ protocol_version: 1, type: 'SyncState', payload: {} }), false);
  assert.equal(wire({ ...record, command_id: marker.battle_id }), false);
  assert.equal(checkEnvelope(examples.wire.accept[0], session), 'BAD_FRAME');
});

test('chat v1: each direction starts with encrypted confirmation; both checks gate sending', () => {
  const first = { ...record, seq: 1 };
  for (const incoming of ['i2r', 'r2i']) {
    const state = { ...session, incoming, next: 1, localVerified: false, peerConfirmed: false };
    const frame = { ...first, direction: incoming };
    assert.equal(checkOpened(frame, state, opened({ ...confirm, direction: incoming })), 'PEER_CONFIRMED');
    assert.equal(checkOpened(frame, state, opened({ ...text, seq: 1, direction: incoming })), 'INVALID_CONTENT');
  }
  for (const flag of ['localVerified', 'peerConfirmed']) {
    assert.equal(decide(text, { [flag]: false }), 'UNVERIFIED');
    assert.equal(decide(marker, { [flag]: false }), 'UNVERIFIED');
  }
});

test('chat v1: stale, duplicate, gap, direction and authenticated header mismatch', () => {
  for (const [delta, expected] of [[{ generation: 8 }, 'STALE'], [{ seq: 1 }, 'DUPLICATE'],
    [{ seq: 3 }, 'GAP'], [{ direction: 'r2i' }, 'BAD_ORDER']]) {
    assert.equal(checkEnvelope({ ...record, ...delta }, session), expected);
  }
  for (const delta of [{ generation: 8 }, { seq: 3 }, { direction: 'r2i' }]) {
    assert.equal(decide({ ...text, ...delta }), 'BAD_ORDER');
  }
  assert.equal(checkOpened(record, session, {
    authenticated: false, get content() { assert.fail('read before authentication'); },
  }), 'AUTH_FAILED');
  assert.equal(session.next, 2);
});

test('chat v1: UTF-8 limits apply to the string, not escaped JSON or character count', () => {
  for (const value of ['a', '中'.repeat(170) + 'ab', '😀'.repeat(128), '<b>集火</b>']) {
    assert.equal(decide({ ...text, text: value }), 'DELIVER');
  }
  for (const value of ['', ' \t\n', '\u3000', '\ud800', '中'.repeat(171), '😀'.repeat(128) + 'a']) {
    assert.equal(decide({ ...text, text: value }), 'INVALID_CONTENT');
  }
});

test('chat v1: markers require the authoritative current battle and round', () => {
  for (const mark of ['focus', 'heal']) assert.equal(decide({ ...marker, mark }), 'DELIVER');
  for (const delta of [{ round: null }, { round: 2 }, { battle_id: null }]) {
    assert.equal(decide(marker, delta), 'EXPIRED');
  }
});

test('chat v1: all nine node types are covered, exports reject sensitive fields', () => {
  const rows = examples.event.accept;
  assert.equal(new Set(rows.map(x => x.node)).size, 9);
  for (const row of rows) {
    for (const field of ['text', 'mark', 'data', 'token', 'key', 'fingerprint', 'room_id',
      'battle_id', 'hand', 'frame', 'ciphertext', 'peer', 'generation', 'message']) {
      assert.equal(event({ ...row, [field]: 'redacted' }), false);
    }
  }
});

test('chat v1: opt-in and both bound humans in the same normal battle are required', () => {
  const ctx = {
    path: '/game-chat', sameBattle: true, twoHumans: true, normalBattle: true,
    seatsBound: true, alreadyOpen: false, bothOpened: true, waitMs: 29999,
  };
  assert.equal(checkOpening(ctx), 'BOUND');
  assert.equal(checkOpening({ ...ctx, path: '/game' }), 'UNSUPPORTED');
  for (const key of ['sameBattle', 'twoHumans', 'seatsBound', 'normalBattle']) {
    assert.equal(checkOpening({ ...ctx, [key]: false }), 'NOT_ELIGIBLE');
  }
  assert.equal(checkOpening({ ...ctx, alreadyOpen: true }), 'ALREADY_OPEN');
  assert.equal(checkOpening({ ...ctx, bothOpened: false }), 'WAIT');
  assert.equal(checkOpening({ ...ctx, waitMs: 30000 }), 'TIMEOUT');
});

test('chat v1: check rate and queue independently before sealing, never wrap sequence', () => {
  const ready = Object.freeze({ ...session, sentLastSecond: 4, queued: 15 });
  assert.equal(checkSend(ready), 'ALLOW');
  assert.equal(checkSend({ ...ready, localVerified: false }), 'UNVERIFIED');
  assert.equal(checkSend({ ...ready, peerConfirmed: false }), 'UNVERIFIED');
  assert.equal(checkSend({ ...ready, sentLastSecond: 5, queued: 0 }), 'LIMIT');
  assert.equal(checkSend({ ...ready, sentLastSecond: 0, queued: 16 }), 'LIMIT');
  assert.equal(checkSend({ ...ready, queued: undefined }), 'LIMIT');
  assert.equal(checkSend({ ...ready, next: 0xffff_ffff }), 'ALLOW');
  assert.equal(checkSend({ ...ready, next: 0x1_0000_0000 }), 'BAD_ORDER');
  assert.equal(checkEnvelope(record, { ...session, next: undefined }), 'BAD_ORDER');
});
