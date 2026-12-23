import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSession } from '../web/transport/session.mjs';

const load = name => JSON.parse(readFileSync(new URL('../protocol/' + name, import.meta.url)));
const examples = load('server-examples.json').examples;
const example = name => structuredClone(examples.find(e => e.name === name).message);
const control = (type, extra) => ({ web_demo_version: 1, command_id: crypto.randomUUID(), type, ...extra });
const result = (request, payload) => ({
  protocol_version: 'web-demo/1', command_id: request.command_id, type: 'ControlResult', payload,
});

async function fixture(t, onTrace) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async url => ({ ok: true, json: () => load(url.split('/').pop()) }));
  const received = [], errors = [], sent = [], activity = [];
  let events, closed = 0, seq = 0;
  const session = createSession(callbacks => {
    events = callbacks;
    return { ready: Promise.resolve(), send: text => sent.push(JSON.parse(text)), close() { closed++; } };
  }, {
    onTrace, onMessage: (m, req) => received.push({ m, req }),
    onError: error => errors.push(error), onClose() {},
    onActivity: (busy, uncertain) => activity.push({ busy, uncertain }),
  });
  function deliver(m) { events.onText(JSON.stringify(m)); }
  function reply(name, id, extra = {}) {
    deliver({ ...example(name), command_id: id, message_seq: ++seq, ...extra });
  }
  const connected = session.connect();
  await new Promise(setImmediate);
  reply('hello_ack', sent[0].command_id);
  await connected;
  received.length = 0;
  t.after(() => session.disconnect());
  return { session, received, errors, activity, deliver, reply, sent, closed: () => closed, events: () => events };
}

async function expire(t, session, req) {
  const rejected = assert.rejects(session.request(req), /超时|未确认/);
  t.mock.timers.tick(7000);
  await rejected;
}

const nodes = trace => trace.steps.map(step => step.node ?? step.state);

test('connection, late verdict, replay and retry keep independent identities', async t => {
  const traces = [];
  const f = await fixture(t, trace => traces.push(trace));
  const hello = traces.at(-1);
  assert.deepEqual(nodes(hello), ['connecting', 'ready', 'serialize', 'transport_send', 'receipt', 'hello_confirmed']);
  assert.notEqual(hello.trace_id, f.sent[0].command_id);
  assert.equal(hello.connection_id, example('hello_ack').payload.connection_id);
  const play = f.session.command('PlayCard', null, { private: 'secret' });
  play.command_id = example('play_applied').command_id;
  await expire(t, f.session, play);
  const waiting = traces.at(-1);
  assert.deepEqual(nodes(waiting), ['serialize', 'transport_send', 'timeout']);
  f.reply('play_applied', play.command_id);
  const first = traces.at(-1);
  assert.equal(first.connection_trace_id, hello.trace_id);
  assert.equal(first.attempt_id, waiting.attempt_id);
  assert.deepEqual(nodes(first), [...nodes(waiting), 'decode', 'authorize', 'dedup', 'rule_check', 'state_commit', 'receipt']);
  assert.ok(Object.isFrozen(first.steps) && first.steps.every(Object.isFrozen));
  assert.doesNotMatch(JSON.stringify(traces), /secret|payload|self_hand|display_name/);
  f.reply('play_applied', play.command_id);
  assert.equal(traces.at(-1), first);
  const { replayTrace } = await import('../web/transport/trace.mjs');
  const replay = [];
  replayTrace(first, step => replay.push(step));
  assert.deepEqual(replay, first.steps);
  assert.equal(f.sent.length, 2);
  const retry = f.session.request(play);
  f.reply('duplicate', play.command_id);
  await retry;
  const second = traces.at(-1);
  assert.deepEqual(f.sent[1], f.sent[2]);
  assert.equal(second.command_id, first.command_id);
  assert.notEqual(second.attempt_id, first.attempt_id);
  assert.deepEqual(nodes(second), ['serialize', 'transport_send', 'dedup', 'receipt']);
  assert.equal(second.steps[2].code, 'DUPLICATE_COMMAND');
  const old = f.events();
  f.session.disconnect();
  assert.equal(nodes(traces.at(-1)).at(-1), 'closed');
  const connected = f.session.connect();
  await new Promise(setImmediate);
  f.reply('hello_ack', f.sent.at(-1).command_id);
  await connected;
  const next = traces.at(-1);
  old.onStatus({ state: 'failed', reason: 'secret' });
  assert.equal(traces.at(-1), next);
  assert.notEqual(next.trace_id, hello.trace_id);
});

test('only correlated, ordered server evidence is included and receipt survives the cap', async t => {
  const traces = [];
  const f = await fixture(t, trace => traces.push(trace));
  const { payload, command_id } = example('play_applied');
  const play = { ...f.session.command('PlayCard'), command_id };
  const pending = f.session.request(play);
  const events = payload.events;
  payload.events = [events[2], events[0], events[0], { ...events[1], command_id: crypto.randomUUID() },
    { ...events[3], trace_id: crypto.randomUUID() }, { ...events[4], explanation_key: 'decode.passed' }];
  f.reply('play_applied', command_id, { payload });
  await pending;
  assert.deepEqual(nodes(traces.at(-1)), ['serialize', 'transport_send', 'decode', 'dedup', 'receipt']);
  const next = f.session.request(play);
  payload.events = Array.from({ length: 64 }, (_, sequence) => ({ ...events[0], event_id: crypto.randomUUID(), sequence }));
  f.reply('play_applied', command_id, { payload });
  await next;
  const trace = traces.at(-1);
  assert.equal(trace.steps.length, 64);
  assert.equal(trace.summarized, true);
  assert.equal(nodes(trace).at(-1), 'receipt');
});

test('observer errors cannot interrupt delivery and local failures are never receipts', async t => {
  const traces = [];
  const f = await fixture(t, trace => { traces.push(trace); throw new Error('renderer'); });
  const play = f.session.command('PlayCard', null, { secret: 1n });
  await assert.rejects(f.session.request(play), TypeError);
  assert.deepEqual(nodes(traces.at(-1)), ['serialize']);
  assert.equal(traces.at(-1).steps[0].outcome, 'rejected');
  assert.equal(f.sent.length, 1);
  const pending = f.session.request(f.session.command('PlayCard'));
  f.reply('join_applied', f.sent.at(-1).command_id);
  await assert.rejects(pending, /连接已结束/);
  assert.ok(!traces.filter(r => r.kind === 'command').some(r => nodes(r).includes('receipt')));
  assert.equal(nodes(traces.at(-1)).at(-1), 'failed');
});

test('failed startup and rejected queue attempts never export free text or invent delivery', async t => {
  const traces = [];
  const callbacks = { onTrace: r => traces.push(r), onActivity() {}, onMessage() {}, onClose() {}, onError: assert.fail };
  const unavailable = createSession(() => { throw new Error('private'); }, callbacks);
  await assert.rejects(unavailable.connect(), /private/);
  assert.deepEqual(nodes(traces.at(-1)), ['connecting', 'failed']);
  t.mock.method(globalThis, 'fetch', async url => ({ ok: true, json: () => load(url.split('/').pop()) }));
  const session = createSession(({ onText }) => ({
    ready: Promise.resolve(), close() {},
    send(text) {
      const m = JSON.parse(text);
      if (m.type !== 'Hello') throw new Error('private');
      queueMicrotask(() => onText(JSON.stringify({ ...example('hello_ack'), command_id: m.command_id })));
    },
  }), callbacks);
  await session.connect();
  await assert.rejects(session.request(session.command('private', { room_id: 'private' })), /private/);
  const rejected = traces.at(-1);
  assert.deepEqual(nodes(rejected), ['serialize', 'transport_send']);
  assert.equal(rejected.steps.at(-1).outcome, 'rejected');
  assert.doesNotMatch(JSON.stringify(traces), /private/);
  session.disconnect();
});

test('late control and certificate replies retain context once and leave unrelated work pending', async t => {
  const f = await fixture(t);
  const quick = control('QuickStart', { scenario: 'normal', display_name: '旅人' });
  const probe = control('CertificateProbe', { case: 'hostname' });
  await expire(t, f.session, quick);
  await expire(t, f.session, probe);
  const join = f.session.command('JoinRoom');
  const pending = f.session.request(join);
  const applied = result(quick, { status: 'applied', code: null, bot_player_id: crypto.randomUUID() });
  f.deliver(applied);
  f.deliver(applied);
  f.deliver({
    protocol_version: 'web-demo/1', command_id: probe.command_id, type: 'CertificateResult',
    payload: {
      case: probe.case, run_id: crypto.randomUUID(), event_id: crypto.randomUUID(),
      source: 'server_runtime', executor: 'node_tls_probe', verified: false, blocked: true,
      code: 'ERR_TLS_CERT_ALTNAME_INVALID', category: 'certificate_error', duration_ms: 1.2,
      protocol: null, cipher: null, certificate_fingerprint256: Array(32).fill('AB').join(':'),
    },
  });
  assert.equal(f.closed(), 0);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.received.map(e => e.req), [quick, probe]);
  assert.equal(f.activity.at(-1).busy, true);
  f.reply('join_rejected', join.command_id);
  assert.equal((await pending).type, 'JoinRoomResult');
});

test('a late command verdict clears only its own uncertain state without resending', async t => {
  const f = await fixture(t);
  const play = f.session.command('PlayCard');
  await expire(t, f.session, play);
  assert.equal(f.activity.at(-1).uncertain, play);
  f.reply('play_applied', crypto.randomUUID());
  assert.equal(f.received.length, 0);
  assert.equal(f.activity.at(-1).uncertain, play);
  f.reply('play_applied', play.command_id);
  f.reply('play_applied', play.command_id);
  assert.equal(f.received.length, 1);
  assert.deepEqual(f.sent.map(m => m.type), ['Hello', 'PlayCard']);
  assert.equal(f.received[0].req, play);
  assert.deepEqual(f.activity.at(-1), { busy: false, uncertain: null });
  assert.equal(f.closed(), 0);
});

test('refresh drops pending and uncertain actions and ignores the old connection after reconnect', async t => {
  const f = await fixture(t);
  const old = f.events();
  const play = f.session.command('PlayCard');
  await expire(t, f.session, play);
  const end = f.session.command('EndTurn');
  const rejected = assert.rejects(f.session.request(end), /连接已结束/);
  old.onClose();
  await rejected;
  assert.deepEqual(f.activity.at(-1), { busy: false, uncertain: null });
  const connected = f.session.connect();
  await new Promise(setImmediate);
  f.reply('hello_ack', f.sent.at(-1).command_id, { message_seq: 1 });
  await connected;
  const join = f.session.command('JoinRoom');
  const current = f.session.request(join);
  old.onClose();
  old.onText('invalid');
  f.reply('play_applied', play.command_id);
  f.reply('play_applied', end.command_id);
  assert.equal(f.activity.at(-1).busy, true);
  f.reply('join_applied', join.command_id);
  assert.equal((await current).type, 'JoinRoomResult');
  t.mock.timers.tick(15000);
  assert.deepEqual(f.activity.at(-1), { busy: false, uncertain: null });
  assert.deepEqual(f.sent.map(m => m.type), ['Hello', 'PlayCard', 'EndTurn', 'Hello', 'JoinRoom']);
  assert.deepEqual(f.received.map(e => e.m.type), ['HelloAck', 'JoinRoomResult']);
  assert.equal(f.closed(), 1);
  assert.deepEqual(f.errors, []);
});

test('expired controls are bounded per connection and cleared on reconnect', async t => {
  const f = await fixture(t);
  const requests = Array.from({ length: 65 }, () => control('QuickStart'));
  for (const req of requests) await expire(t, f.session, req);
  const rejected = { status: 'rejected', code: 'SERVER_BUSY' };
  f.deliver(result(requests[0], rejected));
  f.deliver(result(requests[1], rejected));
  assert.deepEqual(f.received.map(e => e.req), [requests[1]]);
  const connected = f.session.connect();
  await new Promise(setImmediate);
  f.reply('hello_ack', f.sent.at(-1).command_id);
  await connected;
  f.deliver(result(requests[2], rejected));
  assert.deepEqual(f.received.map(e => e.m.type), ['ControlResult', 'HelloAck']);
  assert.deepEqual(f.errors, []);
});

test('a successful QuickStart receipt cannot acknowledge a certificate probe', async t => {
  const f = await fixture(t);
  const probe = control('CertificateProbe', { case: 'untrusted' });
  const rejected = assert.rejects(f.session.request(probe), /连接已结束/);
  f.deliver(result(probe, { status: 'applied', code: null, bot_player_id: crypto.randomUUID() }));
  await rejected;
  assert.equal(f.received.length, 0);
  assert.deepEqual(f.errors, ['回执类型与请求不匹配。']);
});

test('unrelated IDs and pushes cannot complete a pending join', async t => {
  const f = await fixture(t);
  const join = f.session.command('JoinRoom');
  const pending = f.session.request(join);
  f.reply('join_applied', crypto.randomUUID());
  f.reply('peer_state_update', null);
  f.reply('unknown_field', null);
  assert.deepEqual(f.received.map(e => e.m.type), ['StateUpdate', 'ProtocolError']);
  assert.equal(f.activity.at(-1).busy, true);
  f.reply('join_applied', join.command_id);
  assert.equal((await pending).type, 'JoinRoomResult');
});

for (const [type, wrong] of [['JoinRoom','play_applied'], ['PlayCard','join_applied'],
  ['SyncState','peer_state_update'], ['LeaveRoom','room_closed'], ['QuickStart','join_applied']]) {
  test(type + ' rejects a wrong receipt even with the correct command_id', async t => {
    const f = await fixture(t);
    const req = type === 'QuickStart' ? control(type) : f.session.command(type);
    const rejected = assert.rejects(f.session.request(req), /连接已结束/);
    f.reply(wrong, req.command_id);
    await rejected;
    assert.equal(f.received.length, 0);
    assert.equal(f.errors.length, 1);
  });
}

test('sync, protocol rejection and rejected probe match their intended requests', async t => {
  const f = await fixture(t);
  const sync = f.session.command('SyncState');
  const pending = f.session.request(sync);
  f.reply('peer_state_update', sync.command_id, { payload: { ...example('peer_state_update').payload, reason: 'sync' } });
  assert.equal((await pending).type, 'StateUpdate');
  const play = f.session.command('PlayCard');
  const verdict = f.session.request(play);
  f.reply('unknown_field', play.command_id);
  assert.equal((await verdict).type, 'ProtocolError');
  const probe = control('CertificateProbe', { case: 'hostname' });
  const rejected = f.session.request(probe);
  f.deliver(result(probe, { status: 'rejected', code: 'SERVER_BUSY' }));
  assert.equal((await rejected).payload.code, 'SERVER_BUSY');
  assert.equal(f.closed(), 0);
});
