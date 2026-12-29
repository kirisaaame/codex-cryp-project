// Local proof harness. No browser tracing, raw event logging or screenshots.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { requestPath, serveAsset } from '../../server/assets.mjs';
import { origin, serveHttps } from '../../server/loopback-https.mjs';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { startRoom } from '../s6/room-process.mjs';
import { checkRooms, checkReclaimed } from './two-rooms.mjs';

// Select the contract before connecting. A mismatched build must fail the check.
const mode = process.argv[2] ?? '--wired';
if (process.argv.length > 3 || !['--wired', '--unwired', '--rooms'].includes(mode)) {
  throw new Error('Usage: node tests/b19/browser.mjs [--wired|--unwired|--rooms]');
}
const expectedReject = mode === '--unwired' ? 'UNSUPPORTED' : 'NOT_ELIGIBLE';

const files = new Map([
  ['/noise/worker.mjs', 'prototypes/chat-noise/worker.mjs'],
  ['/noise/chat_noise.js', 'target/b19/pkg/chat_noise.js'],
  ['/noise/chat_noise_bg.wasm', 'target/b19/pkg/chat_noise_bg.wasm'],
]);
const assets = new Map();
for (const [path, file] of files) assets.set(path, await readFile(file));
const stop = await serveHttps((req, res) => {
  const path = requestPath(req, res);
  if (!path) return;
  if (path === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Local test</title>');
  if (!assets.has(path)) return serveAsset(req, res, path);
  if (path.endsWith('/worker.mjs')) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'");
  }
  res.writeHead(200, { 'Content-Type': path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' }).end(assets.get(path));
});
const instance = randomUUID();
const players = [1, 2].map(seat => ({ seat, player_id: randomUUID(), connected: true }));
const snapshot = { players, battle_id: randomUUID(), room_id: randomUUID(), scenario: 'normal',
  phase: 'PlayerPhase', experiment_run_id: null, round: 3 };
const synthetic = { kind: 'text', text: '测试-' + randomUUID() };
async function endpoint(page, seat, generation) {
  const arg = { instance, snapshot: { ...snapshot, viewer_player_id: players[seat-1].player_id,
    players: seat === 1 ? players : [...players].reverse() },
    bound: { role: seat === 1 ? 'initiator' : 'responder', generation } };
  await page.evaluate(() => {
    window.worker?.terminate();
    window.worker = new Worker('/noise/worker.mjs', { type: 'module' });
  });
  const call = (op, arg) => page.evaluate(data => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker timeout')), 10000);
    worker.onmessage = e => { clearTimeout(timer); resolve(e.data); };
    worker.onerror = () => { clearTimeout(timer); reject(new Error('worker failed')); };
    worker.postMessage(data);
  }), { op, arg });
  assert.ok(!(await call('start', arg)).code);
  return call;
}
async function pair(pages, mismatch = false) {
  const [a, b] = await Promise.all(pages.map((p, i) => endpoint(p, i+1, mismatch && i ? 8 : 7)));
  for (const [i, [sender, receiver]] of [[a,b],[b,a],[a,b]].entries()) {
    const f = await sender('write');
    assert.ok(f.kind === 'handshake' && f.step === i+1);
    if (mismatch) f.generation = i ? 7 : 8;
    const result = await receiver('receive', f);
    if (mismatch && i === 1) {
      assert.equal(result.code, 'HANDSHAKE_FAILED');
      return;
    }
    assert.ok(!result.code);
  }
  const fingerprint = await a('fingerprint');
  assert.ok(/^[0-9a-f]{64}$/.test(fingerprint) && fingerprint === await b('fingerprint'));
  return { a, b, fingerprint };
}
async function noise(pages) {
  const { a, b, fingerprint } = await pair(pages);
  for (const endpoint of [a, b]) assert.equal((await endpoint('send', synthetic)).code, 'UNVERIFIED');
  for (const [sender, receiver] of [[a,b],[b,a]]) {
    const encrypted = await sender('verify', fingerprint);
    assert.ok(encrypted.kind === 'record' && encrypted.seq === 1);
    const got = await receiver('receive', encrypted);
    const sent = await sender('confirmWritten');
    assert.ok(!got.code && !sent.code);
    if (sender === a) {
      assert.ok(!got.ready && !sent.ready);
      assert.equal((await b('send', synthetic)).code, 'UNVERIFIED');
    } else assert.ok(got.ready && sent.ready);
  }
  for (const [sender, receiver, mark] of [[a,b,'focus'], [b,a,'heal']]) {
    const f = await sender('send', synthetic);
    assert.ok(f.kind === 'record' && f.seq === 2 && !JSON.stringify(f).includes(synthetic.text));
    assert.equal((await receiver('receive', { ...f, generation: 6 })).code, 'STALE');
    assert.ok((await receiver('receive', f)).entry?.text === synthetic.text);
    assert.equal((await receiver('receive', f)).code, 'DUPLICATE');
    const m = await sender('send', { kind: 'marker', mark });
    assert.ok((await receiver('receive', m)).entry?.mark === mark);
  }
  const corrupt = await a('send', synthetic);
  const bytes = Buffer.from(corrupt.data, 'base64');
  bytes[0] ^= 1;
  corrupt.data = bytes.toString('base64');
  const blocked = await b('receive', corrupt);
  assert.ok(blocked.code === 'AUTH_FAILED' && !blocked.entry);
  assert.equal((await b('send', synthetic)).code, 'ENDED');
  await a('close');
  const fresh = await pair(pages);
  assert.ok(fresh.fingerprint !== fingerprint);
  assert.equal((await fresh.a('verify', fingerprint)).code, 'AUTH_FAILED');
  await fresh.b('close');
  await pair(pages, true);
  const rate = await pair(pages);
  for (const [from, to] of [[rate.a, rate.b], [rate.b, rate.a]]) {
    const confirm = await from('verify', rate.fingerprint);
    assert.ok(!(await to('receive', confirm)).code);
    await from('confirmWritten');
  }
  for (let seq = 2; seq <= 6; seq++) {
    const record = await rate.a('send', synthetic);
    assert.equal(record.seq, seq);
    assert.ok((await rate.b('receive', record)).entry?.text === synthetic.text);
  }
  assert.equal((await rate.a('send', synthetic)).code, 'LIMIT');
  await new Promise(done => setTimeout(done, 1100));
  const retry = await rate.a('send', synthetic);
  assert.equal(retry.seq, 7);
  assert.ok((await rate.b('receive', retry)).entry?.text === synthetic.text);
  // Keep all receipts outstanding, including confirmation. Pace the next
  // messages so only capacity can reject sequence 17.
  for (let seq = 8; seq <= 16; seq++) {
    await new Promise(done => setTimeout(done, 210));
    const record = await rate.a('send', synthetic);
    assert.equal(record.seq, seq);
    assert.ok((await rate.b('receive', record)).entry?.text === synthetic.text);
  }
  await new Promise(done => setTimeout(done, 1100));
  assert.equal((await rate.a('send', synthetic)).code, 'LIMIT');
  const ack = { v: 1, kind: 'relay', generation: 7, direction: 'i2r', seq: 1, status: 'written' };
  assert.equal((await rate.a('relay', { ...ack, generation: 6 })).released, false);
  assert.equal((await rate.a('relay', ack)).released, true);
  assert.equal((await rate.a('relay', ack)).released, false);
  const resumed = await rate.a('send', synthetic);
  assert.equal(resumed.seq, 17);
  assert.ok((await rate.b('receive', resumed)).entry?.text === synthetic.text);
  assert.equal((await rate.a('send', synthetic)).code, 'LIMIT');
  await Promise.all([rate.a('close'), rate.b('close')]);
  console.log('Worker: pre-seal rate and capacity, same-sequence retries, scoped written release passed');
  console.log('Noise XX: 2 contexts, 3 steps, dual confirm, text and markers, stale/duplicate, corruption, fresh identity and context mismatch passed');
}

async function transport(page) {
  const proof = await page.evaluate(async () => {
    const { openWebTransport } = await import('/transport/webtransport.mjs');
    const { createSession } = await import('/transport/session.mjs');
    const noop = () => {};
    const s = createSession(openWebTransport, { chat: true, onMessage: noop, onActivity: noop,
      onClose: noop, onError: noop });
    try {
      const hello = await s.connect();
      const result = Promise.withResolvers();
      await s.openChat({
        onFrame: f => result.resolve(f.kind === 'reject' ? f.reason : 'unexpected frame'),
        onClose: () => result.resolve('closed without reject'),
      });
      const reason = await Promise.race([result.promise, new Promise(resolve => setTimeout(resolve, 6000))]);
      const join = await s.request(s.command('JoinRoom', null, { mode: 'create', display_name: 'B19',
        target_room_id: null, experiment_run_id: null }));
      return [hello.type, reason, join.type, join.payload.status];
    } finally { s.disconnect(); }
  });
  assert.deepEqual(proof, ['HelloAck', expectedReject, 'JoinRoomResult', 'applied']);
  console.log('WebTransport: Hello, ' + expectedReject + ', game join on same connection passed');
}

let room;
try {
  room = await startRoom(process.cwd());
  await withFirefox(async browser => {
    if (mode === '--rooms') return checkRooms(browser, origin);
    const pages = await Promise.all([1,2].map(async () => {
      const page = await browser.newPage();
      const response = await page.goto(origin);
      assert.ok(!response.headers()['content-security-policy'].includes('unsafe-eval'));
      return page;
    }));
    await noise(pages);
    await transport(pages[0]);
  });
  if (mode === '--rooms') {
    const report = await room.stop();
    room = undefined;
    checkReclaimed(report.lines);
  }
} finally {
  try {
    if (room) console.log('Room shutdown', (await room.stop()).shutdown);
  } finally { await stop(); }
}
