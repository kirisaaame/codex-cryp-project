import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validEvidence } from '../protocol/replies.mjs';

// Run with SGL_REVIEW_ROOT pointing to a second checkout to compare it with A's v1 examples.
const root = pathToFileURL(resolve(process.env.SGL_REVIEW_ROOT || '.') + '/');
const load = url => JSON.parse(readFileSync(url, 'utf8'));
function example(file, name) {
  const data = load(new URL('../protocol/' + file + '.json', import.meta.url));
  return data.examples.find(item => item.name === name).message;
}
const reply = name => example('server-examples', name);

async function harness(t) {
  const { createSession } = await import(new URL('web/transport/session.mjs', root));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async url => {
    const file = new URL(url.slice(1), root);
    return { ok: true, json: () => load(file) };
  });
  const sent = [], received = [], errors = [];
  let deliver;
  const session = createSession(({ onText }) => {
    deliver = message => onText(JSON.stringify(message));
    return { ready: Promise.resolve(), close() {}, send: text => sent.push(JSON.parse(text)) };
  }, {
    onMessage: m => received.push(m), onActivity() {}, onClose() {}, onError: e => errors.push(e),
  });
  t.after(() => session.disconnect());
  const connecting = session.connect();
  await setImmediate();
  deliver({ ...reply('hello_ack'), command_id: sent[0].command_id });
  await connecting;
  received.length = 0;
  async function expire(message) {
    const pending = assert.rejects(session.request(message), /超时|未确认/);
    t.mock.timers.tick(7000);
    await pending;
  }
  return { session, deliver, sent, received, errors, expire };
}

const probe = kind => ({ type: 'CertificateProbe', case: kind, command_id: crypto.randomUUID(), web_demo_version: 1 });
function report(request) {
  return {
    command_id: request.command_id, type: 'CertificateResult', protocol_version: 'web-demo/1',
    payload: {
      run_id: crypto.randomUUID(), event_id: crypto.randomUUID(), source: 'server_runtime',
      case: request.case, executor: 'node_tls_probe', category: 'certificate_error', verified: false, blocked: true,
      code: request.case === 'hostname' ? 'ERR_TLS_CERT_ALTNAME_INVALID' : 'DEPTH_ZERO_SELF_SIGNED_CERT',
      duration_ms: 1.25, protocol: null, cipher: null, certificate_fingerprint256: Array(32).fill('AB').join(':'),
    },
  };
}

test('review | a late probe cannot replace the latest hostname result', async t => {
  const f = await harness(t);
  const old = probe('untrusted'), next = probe('hostname');
  await f.expire(old);
  const pending = f.session.request(next);
  f.deliver(report(next));
  await pending;
  f.deliver(report(old));
  assert.deepEqual(f.received.map(m => m.payload.case), ['hostname']);
  assert.deepEqual(f.errors, []);
});

test('review | after a timeout, changing a target under the same ID never reaches the wire', async t => {
  const f = await harness(t);
  const original = example('examples', 'play_card');
  await f.expire(original);
  const changed = structuredClone(original);
  changed.payload.target.entity_id = crypto.randomUUID();
  const retry = f.session.request(changed).catch(error => error);
  assert.equal(f.sent.length, 2, 'only Hello and the original play should be sent');
  assert.ok(await retry instanceof Error);
  const query = f.session.request(structuredClone(original));
  f.deliver(reply('play_applied'));
  await query;
  assert.equal(f.received.length, 1);
});

test('review | timed-out QuickStart delivers a single result and permits a new request', async t => {
  const f = await harness(t);
  const quick = { type: 'QuickStart', command_id: crypto.randomUUID(), web_demo_version: 1,
    scenario: 'normal', display_name: '甲' };
  await f.expire(quick);
  f.deliver({ protocol_version: 'web-demo/1', type: 'ControlResult', command_id: quick.command_id,
    payload: { status: 'applied', code: null, bot_player_id: crypto.randomUUID() } });
  const play = f.session.request(example('examples', 'play_card'));
  f.deliver(reply('play_applied'));
  await play;
  assert.deepEqual(f.received.map(m => m.type), ['ControlResult', 'CommandResult']);
  assert.deepEqual(f.errors, []);
});

test('review | a CommandResult cannot acknowledge JoinRoom with a matching ID', async t => {
  const f = await harness(t);
  const join = example('examples', 'create_room');
  const failed = assert.rejects(f.session.request(join));
  const wrong = reply('play_applied');
  wrong.command_id = join.command_id;
  for (const e of wrong.payload.events) e.command_id = e.trace_id = join.command_id;
  f.deliver(wrong);
  await failed;
  assert.equal(f.received.length, 0);
  assert.equal(f.errors.length, 1);
});

test('room | same ID with changed content reports a single dedup rejection', async t => {
  const { GameService } = await import(new URL('server/room/game.mjs', root));
  const game = new GameService();
  t.after(() => game.close());
  const messages = [];
  const client = game.register(m => messages.push(m));
  function send(command) {
    game.receive(client, JSON.stringify(command));
    return messages.at(-1);
  }
  send({ ...game.command(client, 'Hello', { client_version: 'test' }), server_instance_id: null });
  send(game.command(client, 'JoinRoom', { mode: 'create', display_name: '甲', target_room_id: null, experiment_run_id: null }));
  const first = game.command(client, 'SetReady', { ready: true, lobby_generation: 1 });
  const original = send(first);
  assert.equal(original.payload.status, 'applied');
  const changed = send({ ...first, payload: { ...first.payload, ready: false } });
  assert.equal(changed.payload.code, 'COMMAND_ID_CONFLICT');
  assert.equal(changed.payload.snapshot.revision, original.payload.snapshot.revision);
  assert.deepEqual(changed.payload.events.map(e => e.explanation_key),
    ['decode.passed', 'authorize.passed', 'dedup.rejected']);
  assert.ok(validEvidence(changed));
});

for (const [label, input, response] of [
  ['transport error marked as certificate rejection', () => probe('untrusted'), request => {
    const m = report(request);
    Object.assign(m.payload, { category: 'transport_error', code: 'PROBE_TIMEOUT' });
    return m;
  }],
  ['duplicate reporting a successful commit', () => example('examples', 'play_card'), request => {
    const m = reply('duplicate');
    const commit = reply('play_applied').payload.events.at(-1);
    assert.equal(commit.node, 'state_commit');
    m.command_id = request.command_id;
    m.payload.events.push({ ...commit, sequence: 20, command_id: request.command_id, trace_id: request.command_id });
    return m;
  }],
]) {
  test('review | reject before rendering: ' + label, async t => {
    const f = await harness(t);
    const message = input();
    const verdict = f.session.request(message).then(() => 'accepted', () => 'rejected');
    f.deliver(response(message));
    assert.equal(f.received.length, 0);
    assert.equal(await verdict, 'rejected');
    assert.equal(f.errors.length, 1);
  });
}

test('review | one successful send starts the right-hand animation exactly once', async t => {
  const f = await harness(t);
  const order = [];
  const request = example('examples', 'play_card');
  const pending = f.session.request(request, true, () => order.push(f.sent.at(-1).type));
  f.deliver(reply('play_applied'));
  await pending;
  assert.deepEqual(order, ['PlayCard']);
  assert.equal(f.received.length, 1);
});
