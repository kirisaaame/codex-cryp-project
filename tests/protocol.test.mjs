import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import Ajv from 'ajv/dist/2020.js';
import { CARDS, ERROR_TEXT } from '../shared/cards.mjs';
import { decode } from '../protocol/request.mjs';
import { matches } from '../protocol/schema.mjs';
import { REPLY_TYPE, isReplyTo, validEvidence } from '../protocol/replies.mjs';
import { createSession } from '../web/transport/session.mjs';
import { GameService } from '../server/room/game.mjs';

const load = file => JSON.parse(readFileSync(new URL('../protocol/' + file, import.meta.url)));
const server = load('server-message.schema.json'), web = load('web-demo.schema.json');
const samples = load('server-examples.json').examples;
const example = name => structuredClone(samples.find(s => s.name === name).message);
const ajv = new Ajv({ strict: false });
const validateServer = ajv.compile(server), validateWeb = ajv.compile(web);
const quick = () => ({ web_demo_version: 1, type: 'QuickStart', command_id: randomUUID(), display_name: '甲', scenario: 'normal' });
const probe = () => ({ web_demo_version: 1, type: 'CertificateProbe', command_id: randomUUID(), case: 'untrusted' });

test('connection observations keep unobserved parameters null and do not turn transport failures into certificate errors', () => {
  const schema = load('connection-event.schema.json');
  const validate = ajv.compile(schema);
  const ready = { event_id: randomUUID(), trace_id: randomUUID(), sequence: 1, source: 'client_runtime',
    node: 'connection_ready', outcome: 'passed', code: null,
    negotiated: { alpn: null, tls_version: null, group: null, cipher: null } };
  const failure = { ...ready, node: 'connection_failed', outcome: 'rejected', code: 'timeout' };
  delete failure.negotiated;
  for (const [event, expected] of [
    [ready, true], [failure, true], [{ ...failure, node: 'certificate_verify', code: 'hostname' }, true],
    [{ ...failure, node: 'certificate_verify' }, false], [{ ...ready, source: 'teaching_model' }, false],
    [{ ...ready, negotiated: { ...ready.negotiated, key: 'forbidden' } }, false],
  ]) {
    assert.equal(validate(event), expected);
    assert.equal(matches(schema, event), expected);
  }
});

test('v1 samples cover all nine requests, seven replies and the shared error vocabulary', () => {
  const client = load('client-message.schema.json'), requests = load('examples.json').examples;
  const validateClient = ajv.compile(client);
  assert.deepEqual([requests.length, samples.length], [17, 10]);
  for (const { message, expected_schema_valid, name } of requests) {
    assert.equal(validateClient(message), expected_schema_valid, name);
    assert.equal(matches(client, message), expected_schema_valid, name);
  }
  for (const { message, expected_schema_valid, name } of samples) {
    assert.equal(validateServer(message) && validEvidence(message), expected_schema_valid, name);
  }
  for (const [schema, cases] of [[client, requests], [server, samples]]) {
    assert.deepEqual(new Set(cases.filter(c => c.expected_schema_valid).map(c => c.message.type)), new Set(schema.properties.type.enum));
  }
  assert.deepEqual(new Set(Object.keys(REPLY_TYPE)), new Set([...client.properties.type.enum, 'QuickStart', 'CertificateProbe']));
  assert.deepEqual(new Set(Object.keys(ERROR_TEXT)), new Set([...server.$defs.rejection_code.enum, 'DUPLICATE_COMMAND']));
});

test('Rust and Web use the same control request and reply pairs', () => {
  for (const { name, request, message } of load('web-reply-examples.json').examples) {
    assert.deepEqual(decode(JSON.stringify(request), { allowWeb: true }), { message: request }, name);
    assert.ok(validateWeb(message) && matches(web.$defs.response, message, web), name);
    assert.ok(isReplyTo(request, message), name);
    assert.equal(isReplyTo({ ...request, command_id: randomUUID() }, message), false);
    const mixed = { ...message, message_seq: 2 };
    assert.equal(validateWeb(mixed) || matches(web, mixed), false);
    if (message.type === 'CertificateResult') {
      assert.equal(isReplyTo({ ...request, case: 'untrusted' }, message), false);
    }
  }
});

test('two views allow same names but reject conflicting seats, identities and card instances', () => {
  const sample = example('play_applied');
  const { players } = sample.payload.snapshot;
  players[1].display_name = players[0].display_name;
  assert.ok(validateServer(sample) && validEvidence(sample));
  for (const change of [
    s => { s.host_player_id = sample.command_id; },
    s => { s.players[1].player_id = s.players[0].player_id; },
    s => { s.players[1].seat = s.players[0].seat; },
    s => s.players.reverse(),
    s => { s.self_hand[1].card_instance_id = s.self_hand[0].card_instance_id; },
  ]) {
    const m = structuredClone(sample);
    change(m.payload.snapshot);
    assert.ok(validateServer(m));
    assert.equal(validEvidence(m), false);
  }
});

test('projection and original verdict must agree with the current snapshot', () => {
  const join = example('join_applied'), play = example('play_applied'), dup = example('duplicate');
  join.payload.player_id = randomUUID();
  play.payload.snapshot.players[0].hand_count = 0;
  dup.payload.original.committed_revision = dup.payload.snapshot.revision + 1;
  for (const message of [join, play, dup]) {
    assert.ok(validateServer(message));
    assert.equal(validEvidence(message), false);
  }
});

test('both schema validators enforce push IDs, successful joins and result consistency', () => {
  const sync = example('peer_state_update');
  sync.payload.reason = 'sync';
  const joined = example('join_applied');
  joined.payload.snapshot = null;
  const dup = example('duplicate');
  dup.payload.original = null;
  for (const m of [sync, joined, dup, { ...example('hello_ack'), command_id: null },
    { ...example('room_closed'), command_id: randomUUID() }]) {
    assert.equal(validateServer(m), false, m.type);
    assert.equal(matches(server, m), false, m.type);
  }
  const changed = example('play_applied');
  changed.payload.events[0].trace_id = randomUUID();
  assert.equal(validEvidence(changed), false);
  const repeated = example('duplicate');
  repeated.payload.events = example('play_applied').payload.events;
  assert.equal(validEvidence(repeated), false);
});

test('Web control schema is opt-in, closed and consistent between Ajv, browser and decoder', () => {
  const q = quick(), p = probe();
  for (const value of [q, p, { ...p, case: 'hostname' }]) {
    assert.ok(decode(JSON.stringify(value)).error);
    assert.deepEqual(decode(JSON.stringify(value), { allowWeb: true }), { message: value });
    assert.ok(validateWeb(value) && matches(web, value));
  }
  for (const value of [{ ...q, scenario: 'other' }, { ...q, display_name: '' }, { ...q, case: 'hostname' },
    { ...p, case: 'trusted' }, { ...p, host: 'localhost' }, { ...p, command_id: [p.command_id] }]) {
    assert.equal(validateWeb(value), false);
    assert.equal(matches(web, value), false);
    const r = decode(JSON.stringify(value), { allowWeb: true });
    assert.ok(r.error);
    assert.equal(r.command_id, typeof value.command_id === 'string' ? value.command_id : null);
  }
  const wrong = { protocol_version: 'web-demo/1', type: 'ControlResult', command_id: q.command_id,
    payload: { status: 'rejected', code: 'SERVER_BUSY', bot_player_id: randomUUID() } };
  assert.equal(validateWeb(wrong), false);
  assert.equal(matches(web, wrong), false);
});

// Run the real server and browser session in memory. Only delivery time is controlled.
async function sessionFixture(t, failSend) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async path => ({ ok: true, json: () => load(path.split('/').at(-1)) }));
  const sent = [], inbox = [], rendered = [], errors = [];
  const game = new GameService({ certificateProbe: kind => ({
    run_id: randomUUID(), event_id: randomUUID(), case: kind, source: 'server_runtime', executor: 'node_tls_probe',
    verified: false, blocked: true, code: 'DEPTH_ZERO_SELF_SIGNED_CERT', category: 'certificate_error',
    duration_ms: 2, protocol: null, cipher: null, certificate_fingerprint256: Array(32).fill('AB').join(':'),
  }) });
  let receive, uncertain;
  const session = createSession(({ onText }) => {
    receive = m => onText(JSON.stringify(m));
    const client = game.register(m => inbox.push(m));
    return {
      ready: Promise.resolve(), close: () => game.disconnect(client),
      send(text) {
        const request = JSON.parse(text);
        if (request.type === failSend) throw new Error('send failed');
        sent.push(request);
        game.receive(client, text);
        if (sent.at(-1).type === 'Hello') queueMicrotask(() => receive(inbox.shift()));
      },
    };
  }, {
    onMessage(m) { rendered.push(m); }, onActivity(_, current) { uncertain = current; },
    onClose() {}, onError(error) { errors.push(error); },
  });
  t.after(() => { session.disconnect(); game.close(); });
  await session.connect();
  const deliver = () => { while (inbox.length) receive(inbox.shift()); };
  const expire = async promise => {
    const rejected = assert.rejects(promise, /超时|未确认/);
    t.mock.timers.tick(7000);
    await rejected;
  };
  return { session, receive, deliver, expire, sent, inbox, rendered, errors, uncertain: () => uncertain };
}

test('QuickStart permits generated v1 snapshots and a late ControlResult without a disconnect', async t => {
  const f = await sessionFixture(t);
  const pending = f.session.request(quick());
  const ack = f.inbox.pop();
  f.deliver();
  assert.equal(f.rendered.at(-1).payload.snapshot.phase, 'PlayerPhase');
  await f.expire(pending);
  f.receive(ack);
  assert.equal(f.rendered.at(-1).type, 'ControlResult');
  assert.deepEqual(f.errors, []);
  assert.equal(f.sent.length, 2);
});

test('a previous probe cannot overwrite the result of a later probe', async t => {
  const f = await sessionFixture(t);
  const first = f.session.request(probe());
  await setImmediate();
  const old = f.inbox.shift();
  assert.ok(validateWeb(old));
  const falseAlarm = structuredClone(old);
  falseAlarm.payload.category = 'transport_error';
  assert.equal(validateWeb(falseAlarm), false);
  assert.equal(matches(web, falseAlarm), false);
  await f.expire(first);
  const next = f.session.request(probe());
  await setImmediate();
  f.deliver();
  const result = await next;
  f.receive(old);
  assert.equal(f.rendered.at(-1).command_id, result.command_id);
  assert.deepEqual(f.errors, []);
});

test('same ID with the wrong reply type fails before rendering or resolving', async t => {
  const f = await sessionFixture(t);
  const request = quick(), pending = f.session.request(request);
  const wrong = { ...f.inbox[0], command_id: request.command_id };
  f.receive(wrong);
  await assert.rejects(pending, /连接已结束/);
  assert.match(f.errors[0], /不匹配/);
  assert.deepEqual(f.rendered.map(m => m.type), ['HelloAck']);
});

test('unconfirmed mutation retries the same intent, applies one snapshot and rejects conflicting content at dedup', async t => {
  const f = await sessionFixture(t);
  const start = f.session.request(quick());
  f.deliver(); await start;
  const snapshot = f.rendered.findLast(m => m.payload.snapshot).payload.snapshot;
  const card = snapshot.self_hand[0];
  const command = f.session.command('PlayCard', snapshot, {
    card_instance_id: card.card_instance_id,
    target: CARDS[card.definition_id].kind === 'attack' ? { kind: 'enemy', entity_id: snapshot.enemy.entity_id }
      : { kind: 'self', entity_id: snapshot.viewer_player_id },
  });
  const original = f.session.request(command);
  await f.expire(original);
  assert.deepEqual(f.uncertain(), command);
  await assert.rejects(f.session.request({ ...command, round: command.round + 1 }), /不能变更内容/);
  assert.equal(f.sent.length, 3);
  const retry = f.session.request(structuredClone(command));
  assert.equal(f.inbox[0].payload.status, 'applied');
  assert.equal(f.inbox[1].payload.status, 'duplicate');
  assert.equal(f.inbox[1].payload.snapshot.revision, f.inbox[0].payload.snapshot.revision);
  f.deliver(); await retry;
  assert.equal(f.rendered.filter(m => m.command_id === command.command_id).length, 1);
  assert.equal(f.uncertain(), null);
  const other = f.session.request({ ...command, type: 'EndTurn', payload: {} });
  f.deliver();
  const reply = await other;
  assert.equal(reply.payload.code, 'COMMAND_ID_CONFLICT');
  assert.equal(reply.payload.events.at(-1).node, 'dedup');
  assert.deepEqual(f.errors, []);
});

test('a fresh session rejects an unsolicited control reply and ignores the old connection', async t => {
  const f = await sessionFixture(t);
  const original = f.session.request(quick());
  const late = f.inbox.pop();
  f.deliver();
  await f.expire(original);
  f.session.disconnect();
  await f.session.connect();
  f.receive(late); // Callback bound to the previous channel.
  assert.deepEqual(f.errors, []);
  f.inbox.push(late);
  f.deliver(); // Same message on the new channel has no matching request.
  assert.match(f.errors[0], /不匹配/);
});

test('SyncState only resolves on its own reply, never on a peer push or an uncorrelated error', async t => {
  const f = await sessionFixture(t);
  const start = f.session.request(quick());
  f.deliver(); await start;
  const snapshot = f.rendered.findLast(m => m.payload.snapshot).payload.snapshot;
  const request = f.session.command('SyncState', snapshot);
  const pending = f.session.request(request);
  const sync = f.inbox.shift();
  const push = { ...sync, command_id: null, payload: { ...sync.payload, reason: 'ready' } };
  f.receive(push);
  f.receive({ ...push, message_seq: sync.message_seq + 1, type: 'ProtocolError',
    payload: { stage: 'session', fatal: false, code: 'RATE_LIMITED', events: [] } });
  await assert.rejects(f.session.request(request), /等待回执/);
  f.receive({ ...sync, message_seq: sync.message_seq + 2 });
  assert.equal((await pending).payload.reason, 'sync');
  assert.deepEqual(f.errors, []);
});

for (const [issue, change] of [
  ['stale sequence', m => { m.message_seq = 1; }],
  ['wrong instance', m => { m.server_instance_id = randomUUID(); }],
  ['wrong ID', m => { m.command_id = randomUUID(); }],
  ['extra field', m => { m.payload.unexpected = 1; }],
  ['wrong type', m => { m.type = 'CommandResult'; m.payload = { ...example('play_applied').payload, events: [] }; }],
]) {
  test('JoinRoom rejects ' + issue + ' before applying a snapshot', async t => {
    const f = await sessionFixture(t);
    const pending = f.session.request(f.session.command('JoinRoom', null, {
      mode: 'create', target_room_id: null, display_name: '甲', experiment_run_id: null,
    }));
    const reply = f.inbox.shift();
    change(reply);
    f.receive(reply);
    await assert.rejects(pending, /连接已结束/);
    assert.equal(f.errors.length, 1);
    assert.deepEqual(f.rendered.map(m => m.type), ['HelloAck']);
  });
}

test('a failed send never starts an animation or arms a timeout', async t => {
  const f = await sessionFixture(t, 'CertificateProbe');
  let started = false;
  await assert.rejects(f.session.request(probe(), true, () => { started = true; }), /send failed/);
  t.mock.timers.tick(7000);
  assert.equal(started, false);
  assert.deepEqual(f.sent.map(m => m.type), ['Hello']);
  assert.deepEqual(f.errors, []);
});

test('the 7 s deadline distinguishes late reports, without sending a replacement request', async t => {
  const f = await sessionFixture(t);
  const early = f.session.request(probe());
  await setImmediate();
  t.mock.timers.tick(6999);
  f.deliver();
  assert.equal((await early).type, 'CertificateResult');
  const late = f.session.request(probe());
  await setImmediate();
  await f.expire(late);
  assert.equal(f.uncertain(), null);
  f.deliver();
  assert.equal(f.rendered.filter(m => m.type === 'CertificateResult').length, 2);
  assert.equal(f.sent.length, 3);
  assert.deepEqual(f.errors, []);
});

test('a certificate response for a different case never reaches the player', async t => {
  const f = await sessionFixture(t);
  const pending = f.session.request(probe());
  await setImmediate();
  const reply = f.inbox.shift();
  reply.payload.case = 'hostname';
  reply.payload.code = 'ERR_TLS_CERT_ALTNAME_INVALID';
  assert.ok(validateWeb(reply));
  f.receive(reply);
  await assert.rejects(pending, /连接已结束/);
  assert.match(f.errors[0], /不匹配/);
  assert.equal(f.rendered.length, 1);
});

test('event checks allow omitted steps but reject contradictory, reordered or duplicated evidence', () => {
  const good = example('play_applied');
  for (const events of [[], good.payload.events.slice(-1)]) {
    assert.ok(validEvidence({ ...good, payload: { ...good.payload, events } }));
  }
  for (const change of [
    es => { es[1].event_id = es[0].event_id; },
    es => { es[1].sequence = es[0].sequence; },
    es => { es[1].room_id = randomUUID(); },
    es => { es[1].node = 'decode'; es[1].explanation_key = 'decode.passed'; },
    es => { es[1].node = 'rule_check'; es[1].explanation_key = 'rule_check.passed'; },
    es => { es[1].code = 'NOT_HOST'; },
    es => { es[1].outcome = 'rejected'; es[1].explanation_key = 'authorize.rejected'; },
  ]) {
    const changed = structuredClone(good);
    change(changed.payload.events);
    assert.ok(validateServer(changed)); // Structure alone cannot establish this relationship.
    assert.equal(validEvidence(changed), false);
  }
  const duplicate = example('duplicate');
  const extra = good.payload.events[3];
  duplicate.payload.events.push({ ...extra, sequence: 7, command_id: duplicate.command_id, trace_id: duplicate.command_id });
  assert.equal(validEvidence(duplicate), false);
  duplicate.payload.events = [{ ...duplicate.payload.events.at(-1), outcome: 'entered', explanation_key: 'rule_check.entered' }];
  assert.equal(validEvidence(duplicate), false);
  const refused = example('unknown_field');
  const wrong = structuredClone(refused);
  Object.assign(wrong.payload.events[0], { outcome: 'passed', code: null, explanation_key: 'decode.passed' });
  assert.ok(validateServer(wrong));
  assert.equal(validEvidence(wrong), false);
  refused.payload.events[0].node = 'authorize';
  refused.payload.events[0].explanation_key = 'authorize.rejected';
  assert.equal(validEvidence(refused), false);
});

test('protocol errors do not echo invalid identifiers and repeated malformed controls close the session', () => {
  const game = new GameService();
  let closed = false;
  const replies = [];
  const client = game.register(m => replies.push(m), () => { closed = true; });
  try {
    for (const command_id of [null, 'bad', [randomUUID()]]) {
      game.receive(client, JSON.stringify({ ...probe(), command_id }));
    }
    assert.deepEqual(replies.map(m => m.payload.fatal), [false, false, true]);
    assert.ok(replies.every(m => m.command_id === null && m.payload.code === 'MALFORMED_MESSAGE' && validateServer(m)));
    assert.equal(closed, true);
  } finally { game.close(); }
});
