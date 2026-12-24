import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { after, before, test } from 'node:test';
import { serveStatic } from '../../server/static.mjs';
import { certs, origin } from './serve.mjs';

const ca = readFileSync(new URL('ca.pem', certs));
let close;
before(async () => { close = await serveStatic(); });
after(async () => { await close?.(); });

function get(path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = request(origin, { ca, path, agent: false, signal: AbortSignal.timeout(5000), ...options }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('upgrade', (_, socket) => {
      socket.destroy();
      reject(new Error('Static service accepted an upgrade'));
    });
    req.on('error', reject);
    req.end();
  });
}

test('both loopbacks serve the game and verification pages with a restricted CSP', async () => {
  for (const [path, title, family] of [['/', '安全通信实验室', 4], ['/frames', 'QUIC 会话验证', 6]]) {
    const { status, headers, body } = await get(path, { family });
    assert.equal(status, 200);
    assert.ok(body.toString().includes(title));
    assert.equal(headers['x-content-type-options'], 'nosniff');
    const csp = headers['content-security-policy'];
    assert.ok(csp.split('; ').includes("connect-src 'self' https://localhost:4433"));
    assert.doesNotMatch(csp, /unsafe-|\*|wss?:|443[45]/);
  }
  const head = await get('/style.css', { method: 'HEAD' });
  assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers['content-length']), (await get('/style.css')).body.length);
});

test('public assets, browser modules and both schemas match their source files', async () => {
  const assets = [
    'web/public/main.mjs', 'web/public/style.css', 'web/public/assets/mark.svg', 'web/game/controller.mjs',
    'web/visualization/player.mjs', 'web/transport/index.mjs', 'web/transport/session.mjs',
    'web/transport/webtransport.mjs', 'shared/cards.mjs', 'protocol/schema.mjs', 'protocol/strict.mjs', 'protocol/replies.mjs',
    'protocol/server-message.schema.json', 'protocol/web-demo.schema.json',
  ];
  for (const file of assets) {
    const path = '/' + file.replace(/^web\/(public\/)?/, '');
    const { status, body } = await get(path + '?v=1');
    assert.equal(status, 200, path);
    assert.deepEqual(body, readFileSync(new URL('../../' + file, import.meta.url)), path);
  }
  assert.deepEqual((await get('/frames.css')).body, readFileSync(new URL('public/style.css', import.meta.url)));
});

test('no private files, server code, health API or WebSocket upgrade', async () => {
  for (const path of ['/api/health', '/socket', '/server/index.mjs', '/protocol/request.mjs', '/protocol/examples.json',
    '/echo.mjs', '/probe.mjs', '/prototypes/quic-echo/serve.mjs',
    '/local-data/certs/quic/server-key.pem', '/%2e%2e%2f%2e%2e%2flocal-data/certs/quic/server-key.pem',
    '/..%5c..%5cserver%5cindex.mjs']) {
    assert.ok([403, 404].includes((await get(path)).status), path);
  }
  assert.equal((await get('/%zz')).status, 400);
  assert.equal((await get('/', { method: 'POST' })).status, 405);
  assert.equal((await get('/', { headers: { Host: 'localhost:3001' } })).status, 403);
  const upgrade = await get('/socket', { headers: {
    Origin: origin, Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13',
  } });
  assert.equal(upgrade.status, 404);
});
