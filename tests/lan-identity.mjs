// Explicit single-machine check. No invitation file, audit log or screenshot.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../server/index.mjs';
import { cookieName, selectAddress } from '../server/lan/access.mjs';
import { withPlayer } from '../server/lan/browser.mjs';
import { advertise, discover, encodeRoom } from '../server/lan/discovery.mjs';
import { createIdentity } from '../server/lan/identity.mjs';
import { enterGame } from '../server/lan/room.mjs';
import { createRoomJoiner, hostRoom, joinRoom } from '../server/lan/seat.mjs';

let stage = 'select private IPv4 adapter';
const secret = () => randomBytes(16).toString('hex');

// Only the certificate uses the other IP. Never connect or bind to it.
async function checkTLS(lan, wrongIP) {
  stage = wrongIP ? 'wrong IP SAN' : 'other issuer';
  const { address } = lan;
  const other = address === '192.168.7.3' ? '192.168.7.4' : '192.168.7.3';
  const { ca, tlsConfig } = createIdentity(wrongIP ? other : address);
  const issuer = wrongIP ? ca : createIdentity(address).ca;
  const app = await createApp({ port: 0, lab: false, tlsConfig, lan: { address, token: randomBytes(32).toString('hex') } });
  let stop;
  try {
    const code = encodeRoom(address, app.server.address().port);
    stop = await advertise(code, lan, issuer);
    let requests = 0;
    app.server.on('request', () => requests++);
    app.server.on('upgrade', () => requests++);
    // A fetch error alone cannot distinguish certificate refusal from timeout.
    const [[failure]] = await Promise.all([
      once(app.server, 'tlsClientError', { signal: AbortSignal.timeout(30000) }),
      assert.rejects(joinRoom(code, secret()), /^Error: IDENTITY$/),
    ]);
    assert.match(failure.reason, /alert (bad certificate|unknown ca|certificate unknown)/i);
    assert.equal(requests, 0);
    assert.equal(app.game.clients.size, 0);
    console.log('PASS', stage, '– TLS certificate alert, no HTTP or WSS upgrade.');
  } finally {
    stop?.();
    await app.close();
  }
}

async function socketResult(page) {
  return page.evaluate(() => new Promise(resolve => {
    const ws = new WebSocket('wss://' + location.host + '/socket');
    const timer = setTimeout(() => { resolve('timeout'); ws.close(); }, 8000);
    ws.onerror = () => { clearTimeout(timer); resolve('error'); };
    ws.onopen = () => { clearTimeout(timer); resolve('open'); ws.close(); };
  }));
}

// Reuse the test's UDP endpoint and code with a different, otherwise valid
// issuer. A refusal that came from Firefox or HTTP would be too late.
async function checkConflict(lan, port, code, join) {
  stage = 'issuer changed after password prompt';
  const { address } = lan;
  const { ca, tlsConfig } = createIdentity(address);
  const app = await createApp({ port, lab: false, tlsConfig, lan: { address, token: randomBytes(32).toString('hex') } });
  let connections = 0, stop;
  app.server.on('connection', () => connections++);
  try {
    stop = await advertise(code, lan, ca);
    await assert.rejects(join(code, secret()), /^Error: IDENTITY$/);
    assert.equal(connections, 0);
    console.log('PASS issuer changed after password prompt – stopped before TCP.');
    stage = 'UDP available, TCP closed';
    await app.close();
    await assert.rejects(joinRoom(code), /^Error: NETWORK$/);
    console.log('PASS TCP refusal distinguished from missing host and certificate failure.');
  } finally {
    stop?.();
    if (app.server.listening) await app.close();
  }
}

async function checkRestart(lan) {
  const { address } = lan;
  stage = 'first room';
  const password = secret();
  const join = createRoomJoiner();
  const first = await hostRoom(address, password, 0);
  const port = Number(new URL(first.host.url).port);
  let previous;
  try {
    await withPlayer(first.host, async page => {
      await enterGame(page, { code: first.code, locked: true });
      first.publish();
      await assert.rejects(join(first.code), /^Error: NEED_PASSWORD$/);
      previous = await joinRoom(first.code, password);
    });
  } finally { await first.close(); }

  await checkConflict(lan, port, first.code, join);
  stage = 'same-port restart';
  const second = await hostRoom(address, '', port);
  try {
    assert.ok(first.code !== second.code && first.host.ca !== second.host.ca);
    await assert.rejects(discover(first.code, 600), /^Error: UNREACHABLE$/);
    const found = await discover(second.code);
    assert.ok(found.ca === second.host.ca && found.port === port);
    console.log('PASS same-port restart – stale code refused, new issuer discovered.');
    await withPlayer(second.host, async host => {
      await enterGame(host, { code: second.code, locked: false });
      second.publish();
      stage = 'new seat';
      const { invite, room } = await join(second.code);
      assert.ok(invite.token !== previous.invite.token && room !== previous.room);
      await withPlayer(invite, async guest => {
        const context = guest.context();
        const cookie = (await context.cookies(invite.url)).find(c => c.name === cookieName);
        assert.ok(cookie?.secure && cookie.httpOnly && cookie.sameSite === 'Strict' && cookie.value === invite.token);
        assert.ok(await guest.evaluate(() => isSecureContext && !document.cookie));
        stage = 'previous guest cookie';
        await context.addCookies([{ ...cookie, value: previous.invite.token }]);
        assert.equal(await guest.evaluate(async () => (await fetch('/api/health')).status), 403);
        assert.equal(await socketResult(guest), 'error');
        stage = 'current guest cookie';
        await context.addCookies([cookie]);
        await enterGame(guest, { room, code: second.code, locked: false });
        await host.waitForFunction(() => document.querySelector('#peer-name').textContent.includes('队友'));
        stage = 'second WSS upgrade';
        assert.equal(await socketResult(guest), 'error');
        console.log('PASS stale guest denied on HTTPS and WSS, current guest joined once.');
      });
    });
  } finally { await second.close(); }
}

try {
  const lan = selectAddress(process.argv[2]);
  await checkTLS(lan, false);
  await checkTLS(lan, true);
  await checkRestart(lan);
} catch (error) {
  // Playwright diagnostics may contain the full endpoint or entered text.
  const reason = /Timeout|EADDRINUSE|Executable doesn't exist|OpenSSL|ERR_ASSERTION/
    .exec(error.code ?? error.message)?.[0] ?? 'check failed';
  console.error('FAIL', stage, '-', reason);
  process.exitCode = 1;
}
