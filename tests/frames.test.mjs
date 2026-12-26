import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDecoder, encodeFrame, MAX_FRAME } from '../web/transport/frame.mjs';
import { openWebTransport } from '../web/transport/webtransport.mjs';
import { createSession } from '../web/transport/session.mjs';
import { parseStrict } from '../protocol/strict.mjs';
import { matches } from '../protocol/schema.mjs';

const fixture = name => JSON.parse(readFileSync(new URL('../protocol/' + name + '.json', import.meta.url)));

test('shared byte cases at every split and byte by byte', () => {
  for (const { hex, texts, error } of fixture('frame-examples')) {
    const bytes = Buffer.from(hex, 'hex');
    if (texts) assert.deepEqual(Buffer.concat(texts.map(encodeFrame)), bytes);
    function check(parts) {
      const out = [], decoder = createDecoder(t => out.push(t), assert.fail);
      const run = () => { for (const part of parts) decoder.push(part); decoder.end(); };
      if (error) assert.throws(run, { length: /FRAME_LENGTH/, truncated: /TRUNCATED_FRAME/, utf8: TypeError }[error]);
      else { run(); assert.deepEqual(out, texts); }
    }
    check(Array.from(bytes, byte => Uint8Array.of(byte)));
    for (let i = 0; i <= bytes.length; i++) check([bytes.subarray(0, i), bytes.subarray(i)]);
  }
});

test('size bounds apply to UTF-8 bytes, including exactly 65536', () => {
  const max = '😀'.repeat(MAX_FRAME / 4);
  const decoder = createDecoder(text => assert.equal(text, max), assert.fail);
  decoder.push(encodeFrame(max));
  decoder.end();
  for (const bad of ['', max + 'x', '\ud800']) assert.throws(() => encodeFrame(bad));
});

test('partial header, empty body and trickle all expire without prolongation', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const bytes of [[0], [0,0,0,5], [0,0,0,5,32]]) {
    let errors = 0;
    const decoder = createDecoder(assert.fail, e => { errors++; assert.equal(e.message, 'FRAME_TIMEOUT'); });
    decoder.push(new Uint8Array(bytes));
    t.mock.timers.tick(4999);
    assert.equal(errors, 0);
    decoder.push(Uint8Array.of(32));
    t.mock.timers.tick(1);
    assert.equal(errors, 1);
    decoder.push(encodeFrame('{}'));
  }
});

test('strict browser decoder and bundled schemas agree on all 27 v1 examples', () => {
  for (const [file, schema] of [['examples','client-message.schema'], ['server-examples','server-message.schema']]) {
    const contract = fixture(schema);
    for (const { name, message, expected_schema_valid } of fixture(file).examples) {
      assert.equal(matches(contract, parseStrict(JSON.stringify(message))), expected_schema_valid, name);
    }
  }
  for (const text of ['{"x":1,"x":2}', '{"x":1,"\\u0078":2}', '['.repeat(17)+']'.repeat(17),
    '{}{}', '1.01', '1.0', '9007199254740992', '"\\ud800"']) assert.throws(() => parseStrict(text));
  assert.doesNotThrow(() => parseStrict('['.repeat(16)+']'.repeat(16)));
});

test('web controls have a closed schema distinct from v1', () => {
  const schema = fixture('web-demo.schema');
  const command_id = crypto.randomUUID();
  const request = { web_demo_version: 1, command_id, type: 'QuickStart', scenario: 'normal', display_name: '旅人' };
  const reply = { protocol_version: 'web-demo/1', command_id, type: 'ControlResult', payload: { status: 'applied', code: null, bot_player_id: crypto.randomUUID() } };
  assert.ok(matches(schema, request) && matches(schema, reply));
  for (const bad of [{ ...request, hp: 2 }, { ...request, web_demo_version: 2 }, { ...request, display_name: '' },
    { ...reply, payload: { status: 'applied', code: null } }, { ...reply, type: 'CertificateResult' }]) {
    assert.equal(matches(schema, bad), false);
  }
});

function mockTransport(t, write, ready = Promise.resolve()) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'WebTransport');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'WebTransport', previous);
    else delete globalThis.WebTransport;
  });
  const done = Promise.withResolvers();
  class Fake {
    ready = ready;
    closed = done.promise;
    close() { done.resolve(); }
    createBidirectionalStream() {
      let source;
      const readable = new ReadableStream({ start(controller) { source = controller; } });
      return { readable, writable: new WritableStream({ write, close() { source.close(); done.resolve(); } }) };
    }
  }
  Object.defineProperty(globalThis, 'WebTransport', { configurable: true, value: Fake });
}

test('bounded FIFO includes in-flight write and close fires once', async t => {
  const pending = Promise.withResolvers(), sent = [];
  mockTransport(t, bytes => { sent.push(new TextDecoder().decode(bytes.subarray(4))); return pending.promise; });
  let closed = 0;
  const ch = openWebTransport({ onText: assert.fail, onClose: () => closed++ });
  assert.throws(() => ch.send('1'));
  await ch.ready;
  assert.throws(() => ch.send('x'.repeat(MAX_FRAME + 1)));
  const completed = [];
  const writes = Array.from({ length: 128 }, (_, i) => ch.send(String(i)).then(() => completed.push(i)));
  assert.throws(() => ch.send('129'), /队列/);
  await new Promise(setImmediate);
  assert.deepEqual(sent, ['0']);
  assert.deepEqual(completed, []);
  pending.resolve();
  await Promise.all(writes);
  assert.deepEqual(completed, Array.from({ length: 128 }, (_, i) => i));
  assert.deepEqual(sent, Array.from({ length: 128 }, (_, i) => String(i)));
  ch.close(); ch.close();
  assert.equal(closed, 1);
  assert.throws(() => ch.send('1'));
});

test('connection timeout and close before ready reject promptly', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mockTransport(t, assert.fail, new Promise(() => {}));
  for (const early of [true,false]) {
    let closed = 0;
    const ch = openWebTransport({ onText: assert.fail, onClose: () => closed++ });
    if (early) ch.close();
    else { await Promise.resolve(); t.mock.timers.tick(5000); }
    await assert.rejects(ch.ready);
    assert.equal(closed,1);
  }
});

test('async write failure rejects pending Hello and releases the session', async t => {
  mockTransport(t, () => { throw new Error('write failed'); });
  t.mock.method(globalThis, 'fetch', async url => ({ ok: true, json: () => fixture(url.split('/').pop().replace('.json','')) }));
  let closed = 0;
  const traces = [];
  const session = createSession(openWebTransport, { onMessage: assert.fail, onError: assert.fail,
    onTrace: trace => traces.push(trace),
    onClose: () => closed++, onActivity() {} });
  await assert.rejects(session.connect(), /连接已结束/);
  assert.equal(closed,1);
  assert.deepEqual(traces.at(-1).steps.map(s => s.node ?? s.state),
    ['connecting', 'ready', 'serialize', 'transport_send', 'failed']);
  assert.equal(traces.at(-1).steps.at(-1).cause, 'undetermined');
  assert.doesNotMatch(JSON.stringify(traces), /write failed|certificate_verify|receipt/);
});

test('stalled write closes once at the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mockTransport(t, () => new Promise(() => {}));
  const events = [];
  let closed = 0;
  const ch = openWebTransport({ onText: assert.fail, onStatus: e => events.push(e), onClose: () => closed++ });
  await ch.ready;
  const inFlight = assert.rejects(ch.send('{}'), /WRITE_TIMEOUT/);
  const queued = assert.rejects(ch.send('{}'), /WRITE_TIMEOUT/);
  await Promise.resolve();
  t.mock.timers.tick(5000);
  await Promise.all([inFlight, queued]);
  assert.equal(closed, 1);
  assert.equal(events.at(-1).reason, 'WRITE_TIMEOUT');
  assert.throws(() => ch.send('{}'));
});

test('new session ignores stale callbacks and rejects an unrelated HelloAck', async t => {
  t.mock.method(globalThis, 'fetch', async url => ({ ok: true, json: () => fixture(url.split('/').pop().replace('.json','')) }));
  const channels = [], messages = [], errors = [];
  const session = createSession(events => {
    const channel = { ...events, ready: Promise.resolve(), close() {}, send(text) { channel.sent = JSON.parse(text); } };
    channels.push(channel);
    return channel;
  }, { onActivity() {}, onMessage: m => messages.push(m), onClose() {}, onError: e => errors.push(e) });
  const ack = fixture('server-examples').examples[0].message;
  const old = session.connect();
  await new Promise(setImmediate);
  const ended = assert.rejects(old, /连接已结束/);
  const current = session.connect();
  await ended;
  await new Promise(setImmediate);
  channels[0].onClose();
  channels[0].onText('bad');
  channels[1].onText(JSON.stringify({ ...ack, command_id: channels[0].sent.command_id }));
  await assert.rejects(current, /连接已结束/);
  assert.equal(messages.length, 0);
  assert.deepEqual(errors, ['握手回执不匹配。']);
});
