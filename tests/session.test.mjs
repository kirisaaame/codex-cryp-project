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

async function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async url => ({ ok: true, json: () => load(url.split('/').pop()) }));
  const received = [], errors = [], sent = [], activity = [];
  let events, closed = 0, seq = 0;
  const session = createSession(callbacks => {
    events = callbacks;
    return { ready: Promise.resolve(), send: text => sent.push(JSON.parse(text)), close() { closed++; } };
  }, {
    onMessage: (m, req) => received.push({ m, req }),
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
