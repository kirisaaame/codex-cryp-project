import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chatContext } from '../web/chat/context.mjs';
import { createOutbox } from '../web/chat/outbox.mjs';
import { parseChat, startChat } from '../web/transport/chat.mjs';
import { createDecoder, encodeFrame } from '../web/transport/frame.mjs';

const load = name => JSON.parse(readFileSync(new URL('../protocol/chat-v1.' + name + '.json', import.meta.url)));
const schema = load('schema'), { wire } = load('examples');
function sender() {
  const binding = { generation: 7, outgoingDirection: 'i2r' };
  let clock = 0, calls = 0;
  const queue = createOutbox(binding, () => clock);
  return {
    send: seq => queue.send({ generation: 7, direction: 'i2r', seq, kind: seq === 1 ? 'confirm' : 'text' },
      record => { calls++; return record; }),
    relay: (seq, overrides) => queue.relay({
      kind: 'relay', status: 'written', generation: 7, direction: 'i2r', seq, ...overrides,
    }),
    at: time => { clock = time; },
    calls: () => calls,
    close: queue.close,
  };
}

test('pre-seal rate limit excludes confirmation, slides at exactly 1000 ms and preserves sequence', () => {
  const s = sender();
  for (let seq = 1; seq <= 6; seq++) {
    s.at(seq === 1 ? 0 : (seq - 2) * 100);
    assert.equal(s.send(seq).seq, seq);
    assert.equal(s.relay(seq), true);
  }
  s.at(999);
  assert.equal(s.send(7).code, 'LIMIT');
  assert.equal(s.calls(), 6);
  s.at(1000);
  assert.equal(s.send(7).seq, 7);
  assert.equal(s.send(8).code, 'LIMIT');
  s.at(1100);
  assert.equal(s.send(8).seq, 8);
  assert.equal(s.calls(), 8);
});

test('16 pending including confirmation, only unique written for this binding restores a slot', () => {
  const s = sender();
  for (let seq = 1; seq <= 16; seq++) {
    s.at(seq * 205);
    assert.equal(s.send(seq).seq, seq);
  }
  s.at(4000);
  for (const patch of [{ status: 'queued' }, { generation: 6 }, { direction: 'r2i' }, { seq: 17 }]) {
    assert.equal(s.relay(1, patch), false);
    assert.equal(s.send(17).code, 'LIMIT');
  }
  assert.equal(s.calls(), 16);
  assert.equal(s.relay(1), true);
  assert.equal(s.relay(1), false);
  assert.equal(s.send(17).seq, 17);
  assert.equal(s.send(18).code, 'LIMIT');
  assert.equal(s.calls(), 17);
  s.close();
  assert.equal(s.relay(2), false);
  assert.equal(s.send(18).code, 'ENDED');
  assert.equal(sender().send(1).seq, 1);
});
test('chat-v1: strict directional browser adapter matches all wire fixtures', () => {
  for (const f of wire.accept) for (const server of [true, false]) {
    const decode = () => parseChat(JSON.stringify(f), schema, server);
    if ((server ? ['open','cancel'] : ['bound','reject','relay']).includes(f.kind)) assert.throws(decode, /BAD_FRAME/);
    else assert.deepEqual(decode(), f);
  }
  for (const text of [...wire.reject.map(f => JSON.stringify(f)), '{"v":1,"v":1,"kind":"cancel"}',
    '{"v":1e0,"kind":"cancel"}', JSON.stringify({ ...wire.accept[7], data: 'AB==' })]) {
    for (const server of [true, false]) assert.throws(() => parseChat(text, schema, server), /^Error: BAD_FRAME$/);
  }
});
test('chat-v1: fragmented and combined frames, byte limit before body', () => {
  const output = [];
  const decoder = createDecoder(s => output.push(s.length), assert.fail, 4096);
  const bytes = Buffer.concat([encodeFrame('x'.repeat(4096)), encodeFrame('{}')]);
  decoder.push(bytes.subarray(0, 2));
  decoder.push(bytes.subarray(2, 299));
  decoder.push(bytes.subarray(299));
  assert.deepEqual(output, [4096, 2]);
  assert.throws(() => decoder.push(Uint8Array.of(0,0,16,1)), /FRAME_LENGTH/);
});
test('chat-v1: deterministic context by seat and role, ignoring REV and viewer order', () => {
  const id = n => '00000000-0000-4000-8000-00000000000' + n;
  const players = [1,2].map(seat => ({ seat, player_id: id(seat), connected: true }));
  const snapshot = { scenario: 'normal', phase: 'PlayerPhase', experiment_run_id: null, players,
    room_id: id(3), battle_id: id(4), viewer_player_id: id(1) };
  const bound = { generation: 12, role: 'initiator' };
  const bytes = chatContext(id(5), snapshot, bound);
  assert.equal(new TextDecoder().decode(bytes), JSON.stringify(['tactics', 1, id(5), id(3), id(4), 1, id(1), 2, id(2), 12]));
  assert.deepEqual(bytes, chatContext(id(5), { ...snapshot, revision: 123, viewer_player_id: id(2),
    players: [...players].reverse() }, { ...bound, role: 'responder' }));
  for (const patch of [{ room_id: id(6) }, { battle_id: id(6) }, { players: [players[0], { ...players[1], player_id: id(6) }] }]) {
    assert.notDeepEqual(bytes, chatContext(id(5), { ...snapshot, ...patch }, bound));
  }
  assert.notDeepEqual(bytes, chatContext(id(6), snapshot, bound));
  assert.notDeepEqual(bytes, chatContext(id(5), snapshot, { ...bound, generation: 13 }));
  for (const patch of [{ viewer_player_id: id(2) }, { scenario: 'duplicate_request' }, { battle_id: null },
    { players: [players[0], players[0]] }, { players: [players[0], { ...players[1], connected: false }] }]) {
    assert.throws(() => chatContext(id(5), { ...snapshot, ...patch }, bound), /NOT_ELIGIBLE/);
  }
});
test('chat writer counts in-flight frame, returns ordered completions and cleans up once', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(schema));
  const gate = Promise.withResolvers(), writes = [];
  const transport = { createBidirectionalStream: async () => ({
    readable: new ReadableStream(),
    writable: new WritableStream({ async write(bytes) {
      const frame = JSON.parse(new TextDecoder().decode(bytes.subarray(4)));
      writes.push(frame.kind === 'open' ? 0 : frame.seq);
      if (frame.seq === 1) await gate.promise;
    } }),
  }) };
  const controller = new AbortController();
  let closed = 0, released = 0;
  const chat = await startChat(transport, controller.signal, { onClose: () => closed++ }, () => released++);
  assert.throws(() => chat.send(wire.accept[0]), /BAD_ORDER/);
  const send = seq => chat.send({ ...wire.accept[7], seq });
  const pending = Array.from({ length: 16 }, (_, i) => send(i+1));
  assert.throws(() => send(17), /LIMIT/);
  gate.resolve();
  await Promise.all(pending);
  assert.deepEqual(writes, Array.from({ length: 17 }, (_, i) => i));
  controller.abort();
  chat.close();
  assert.equal(closed, 1);
  assert.equal(released, 1);
  assert.throws(() => send(18), /ENDED/);
});

test('old close cannot cancel an open or bound client stream', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(schema));
  let input;
  const transport = { createBidirectionalStream: async () => ({
    readable: new ReadableStream({ start(controller) { input = controller; } }),
    writable: new WritableStream(),
  }) };
  const frames = [], done = Promise.withResolvers();
  await startChat(transport, new AbortController().signal, {
    onFrame: f => frames.push(f.kind), onClose: done.resolve,
  }, () => {});
  const close = generation => ({ v: 1, kind: 'close', generation, reason: 'ENDED' });
  for (const f of [close(6), wire.accept[3], close(6), wire.accept[7], close(7)]) {
    input.enqueue(encodeFrame(JSON.stringify(f)));
  }
  assert.equal(await done.promise, 'ENDED');
  assert.deepEqual(frames, ['bound', 'record', 'close']);
});
