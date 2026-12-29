// Opt-in loopback fixture, no LAN sockets, discovery, firewall or system trust.
// Use A's admission coordinator and C's real room. Replace only the fixed target
// resolver with a dynamic localhost endpoint and supply a test-only ticket POST.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { createServer } from 'node:https';
import { certs } from '../../server/loopback-https.mjs';
import { requestPath, serveAsset } from '../../server/assets.mjs';
import { startLanChatChild } from '../../server/lan/chat-child.mjs';
import { connect } from '../b19/two-rooms.mjs';

const slots = new Map(), receipts = [];
let child, origin, target, stage = 'start', tickets = 0;
const pem = name => readFileSync(new URL(name + '.pem', certs));
const listener = createServer({ cert: pem('server'), key: pem('server-key'), minVersion: 'TLSv1.3' }, async (req, res) => {
  if (!target || !origin || req.headers.host !== new URL(origin).host) return res.writeHead(403).end();
  res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' " + new URL(target).origin);
  const path = requestPath(req, res);
  if (!path) return;
  if (path === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html>');
  if (path === '/transport/lan-target.mjs') {
    return res.writeHead(200, { 'Content-Type': 'text/javascript' })
      .end('export function lanTarget(){ return ' + JSON.stringify(target) + ' }');
  }
  if (path === '/api/lan/ticket') {
    const slot = slots.get(req.headers.cookie);
    if (req.method !== 'POST' || req.headers.origin !== origin || req.url !== path || !slot) {
      return res.writeHead(403).end();
    }
    slots.delete(req.headers.cookie);
    try {
      const bytes = await slot.takeTicket();
      tickets++;
      return res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' })
        .end(bytes, () => bytes.fill(0));
    } catch { return res.writeHead(403).end(); }
  }
  return serveAsset(req, res, path);
});
listener.listen(0, '127.0.0.1');
await once(listener, 'listening');
const pagePort = listener.address().port;
origin = 'https://localhost:' + pagePort;
const options = { address: '127.0.0.1', testPagePort: pagePort, ca: pem('ca'),
  quic: { cert: pem('server'), key: pem('server-key') }, onJoined: event => receipts.push(event) };
const waitFor = async check => {
  for (let n = 0; n < 200; n++) {
    if (check()) return;
    await sleep(15);
  }
  throw new Error('receipt timeout');
};
async function client(browser, slot) {
  const page = await browser.newPage();
  const value = randomUUID();
  slots.set('__Host-test=' + value, slot);
  await page.context().addCookies([{ name: '__Host-test', value, url: origin, secure: true,
    httpOnly: true, sameSite: 'Strict' }]);
  await page.goto(origin);
  stage += ' connect';
  await page.evaluate(connect, true);
  stage += ' join';
  return (op, arg) => page.evaluate(([op, arg]) => window.peer[op](arg), [op, arg]);
}

async function exercise(browser) {
  stage = 'explicit endpoint';
  const page = await browser.newPage();
  await page.goto(origin);
  assert.ok(await page.evaluate(async target => {
    for (const url of [target.replace('/game-chat','/game'), target + '?other=1']) {
      const wt = new WebTransport(url, { allowPooling: false, requireUnreliable: true });
      wt.closed.catch(() => {});
      try { await wt.ready; return false; } catch { /* exact path required */ }
    }
    return true;
  }, target));
  await page.close();
  stage = 'cancel and reissue';
  const first = child.reserveHost();
  const cancelled = await first.takeTicket();
  first.cancel();
  await assert.rejects(client(browser, { takeTicket: async () => cancelled }));
  assert.equal(tickets, 1);
  assert.equal(child.publishedRoom(), null);
  const rejected = await client(browser, child.reserveHost());
  await assert.rejects(rejected('join', randomUUID()));
  assert.equal(child.publishedRoom(), null);
  assert.equal(receipts.length, 0);
  async function nextSlot(host) {
    let slot;
    await waitFor(() => {
      try { slot = host ? child.reserveHost() : child.reserveGuest(); }
      catch (e) { if (e.message !== 'RESERVED') throw e; }
      return !!slot;
    });
    return slot;
  }
  stage = 'host';
  const host = await client(browser, await nextSlot(true));
  const id = await host('join', null);
  await waitFor(() => receipts.length === 1);
  assert.ok(child.publishedRoom() === id && receipts[0].seat === 1 && receipts[0].room_id === id);
  stage = 'wrong room';
  const wrong = await client(browser, child.reserveGuest());
  await assert.rejects(wrong('join', randomUUID()));
  assert.equal(receipts.length, 1);
  assert.ok(child.publishedRoom() === id);
  stage = 'guest';
  const guest = await client(browser, await nextSlot(false));
  assert.ok(await guest('join', id) === id);
  await waitFor(() => receipts.length === 2);
  assert.ok(receipts[1].seat === 2 && receipts[1].room_id === id && child.publishedRoom() === null);
  assert.ok(receipts.every(r => r.server_instance_id === child.instance));
  assert.throws(() => child.reserveGuest(), /FULL/);
  cancelled.fill(0);
  stage = 'battle';
  await host('ready');
  await guest('ready');
  await host('start');
  const pair = [host, guest];
  let last;
  for (const side of [0, 1]) {
    stage = 'open ' + side;
    await Promise.all(pair.map(run => run('open')));
    await Promise.all([host('bind', 'initiator'), guest('bind', 'responder')]);
    for (const step of [1,2,3]) {
      await Promise.all([pair[(step-1)%2]('write', step), pair[step%2]('read', step)]);
    }
    const [a,b] = await Promise.all(pair.map(run => run('digest')));
    assert.ok(a === b && a !== last && /^[0-9a-f]{64}$/.test(a));
    last = a;
    stage = 'relay ' + side;
    for (const seq of [1,2]) {
      for (const i of [0,1]) {
        const text = seq === 2 ? '测试-' + i : undefined;
        await Promise.all([pair[i]('send', { seq, text, digest: a }), pair[1-i]('receive', { seq, text })]);
      }
    }
    stage = 'independent close ' + side;
    await Promise.all([pair[side]('finish', true), pair[1-side]('finish', false)]);
    await Promise.all(pair.map(run => run('sync')));
  }
  assert.equal(tickets, 5);
  stage = 'shutdown';
  await child.close();
  for (const run of pair) assert.equal(await run('shutdown'), true);
}

try {
  child = await startLanChatChild(options);
  target = 'https://localhost:' + child.port + '/game-chat';
  await withFirefox(exercise);
  const probe = createSocket('udp4');
  try {
    probe.bind(child.port, '127.0.0.1');
    await once(probe, 'listening');
  } finally { probe.close(); }
  console.log(JSON.stringify({ loopback: true, seats: receipts.length, ticketResponses: tickets, revokedRejected: 1, bindings: 2,
    rejectedTargets: 2, roomClosed: 2, verifiedRecords: 8, independentCloses: 2, syncAfterClose: 4, rebound: true }));
} catch {
  throw new Error('LAN integration failed at ' + stage + ', tickets=' + tickets + ', seats=' + receipts.length);
} finally {
  await child?.close();
  listener.close();
  listener.closeAllConnections();
}
