import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server/index.mjs';
import { createTlsLab } from '../server/security/tls-lab.mjs';

async function client(url) {
  const ws = new WebSocket(url.replace('http', 'ws') + '/socket');
  const messages = [], waiters = new Map();
  ws.on('message', bytes => { const m = JSON.parse(bytes); messages.push(m); const waiter = waiters.get(m.command_id); if (waiter) { waiters.delete(m.command_id); waiter(m); } });
  await new Promise((yes, no) => { ws.once('open', yes); ws.once('error', no); });
  const send = (type, payload, context = {}) => new Promise((resolve, reject) => {
    const id = randomUUID(), msg = { protocol_version: 1, command_id: id, server_instance_id: null, room_id: null, battle_id: null, round: null, ...context, type, payload };
    const timer = setTimeout(() => reject(new Error('Network reply timeout')), 3000);
    waiters.set(id, m => { clearTimeout(timer); resolve(m); }); ws.send(JSON.stringify(msg));
  });
  const hello = await send('Hello', { client_version: 'network-test' });
  return { ws, messages, send: (type, payload, context = {}) => send(type, payload, { server_instance_id: hello.server_instance_id, ...context }) };
}

test('real WebSocket clients share a room, readiness, battle and disconnect state', async () => {
  const app = await createApp({ port: 0, lab: false, rate: 10000 });
  const a = await client(app.url), b = await client(app.url);
  try {
    const created = await a.send('JoinRoom', { mode: 'create', target_room_id: null, display_name: 'A', experiment_run_id: null });
    const roomId = created.payload.snapshot.room_id;
    await b.send('JoinRoom', { mode: 'join', target_room_id: roomId, display_name: 'B', experiment_run_id: null });
    const context = { room_id: roomId };
    await Promise.all([a.send('SetReady', { ready: true, lobby_generation: 1 }, context), b.send('SetReady', { ready: true, lobby_generation: 1 }, context)]);
    const started = await a.send('StartBattle', { lobby_generation: 1 }, context);
    assert.equal(started.payload.snapshot.self_hand.length, 5); assert.equal(started.payload.snapshot.phase, 'PlayerPhase');
    const peer = await b.send('SyncState', {}, context); assert.deepEqual(peer.payload.snapshot.players, started.payload.snapshot.players);
    assert.equal(peer.payload.snapshot.self_hand.some(c => started.payload.snapshot.self_hand.some(x => x.card_instance_id === c.card_instance_id)), false);
    const peerObservedAbort = new Promise(resolve => { const observe = bytes => { if (JSON.parse(bytes).payload?.snapshot?.phase === 'Aborted') { b.ws.off('message', observe); resolve(); } }; b.ws.on('message', observe); });
    a.ws.close(); await peerObservedAbort;
    const aborted = await b.send('SyncState', {}, context); assert.equal(aborted.payload.snapshot.phase, 'Aborted');
    const response = await fetch(app.url + '/api/health'); assert.equal(response.status, 200);
  } finally { a.ws.terminate(); b.ws.terminate(); await app.close(); }
});

test('browser modules and the response schema are served without exposing server or test files', async () => {
  const app = await createApp({ port: 0, lab: false });
  try {
    for (const path of ['/main.mjs', '/game/controller.mjs', '/transport/session.mjs', '/visualization/player.mjs', '/visualization/lessons.mjs',
      '/chat/model.mjs', '/chat/ui.mjs', '/chat/controller.mjs',
      '/shared/cards.mjs', '/protocol/schema.mjs', '/protocol/replies.mjs', '/protocol/web-demo.schema.json',
      '/protocol/server-message.schema.json']) {
      const response = await fetch(app.url + path);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-type'), path.endsWith('.json') ? /json/ : /javascript/, path);
      assert.ok((await response.text()).length, path);
    }
    const worker = await fetch(app.url + '/noise/worker.mjs');
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get('content-security-policy'), /script-src 'self' 'wasm-unsafe-eval'/);
    assert.match(await worker.text(), /chat_noise\.js/);
    for (const path of ['/server/index.mjs', '/server/room/game.mjs', '/tests/game.test.mjs',
      '/protocol/request.mjs', '/protocol/examples.json', '/web/server/index.mjs', '/target/b19/pkg/chat_noise.js']) {
      assert.equal((await fetch(app.url + path)).status, 404, path);
    }
  } finally { await app.close(); }
});

test('cross-origin browser WebSocket upgrades are rejected', async () => {
  const app = await createApp({ port: 0, lab: false });
  try {
    const ws = new WebSocket(app.url.replace('http', 'ws') + '/socket', { origin: 'https://third-party.example' });
    const outcome = await new Promise(resolve => { ws.once('open', () => resolve('opened')); ws.once('error', () => resolve('rejected')); });
    assert.equal(outcome, 'rejected'); ws.terminate();
  } finally { await app.close(); }
});

test('shutdown closes active browser and HTTP sockets within a bounded time', async () => {
  const app = await createApp({ port: 0, lab: true });
  const c = await client(app.url);
  await fetch(app.url + '/api/health');
  await app.tlsLab.probe('untrusted');
  let deadline;
  try {
    await Promise.race([app.close(), new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Shutdown exceeded 2 seconds')), 2000); })]);
  } finally { clearTimeout(deadline); c.ws.terminate(); }
});

test('real TLS verification rejects untrusted and mismatched certs, with a trusted control', async () => {
  const lab = await createTlsLab();
  try {
    const untrusted = await lab.probe('untrusted'); assert.equal(untrusted.blocked, true); assert.equal(untrusted.code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    const hostname = await lab.probe('hostname'); assert.equal(hostname.blocked, true); assert.equal(hostname.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
    const trusted = await lab.probe('trusted'); assert.equal(trusted.verified, true); assert.equal(trusted.protocol, 'TLSv1.3');
    assert.ok(trusted.cipher); assert.ok(untrusted.duration_ms > 0); assert.equal(untrusted.executor, 'node_tls_probe');
    assert.equal(JSON.stringify(untrusted).includes('PRIVATE KEY'), false);
  } finally { await lab.close(); }
});

test('closing the lab settles an active probe without a certificate verdict', async () => {
  const lab = await createTlsLab();
  const pending = lab.probe('trusted');
  await lab.close();
  const outcome = await pending;
  assert.equal(outcome.blocked, false);
  assert.equal(outcome.verified, false);
  assert.equal(outcome.category, 'transport_error');
  assert.equal(outcome.code, 'PROBE_CLOSED');
  assert.throws(() => lab.probe('trusted'), /closed/);
});
