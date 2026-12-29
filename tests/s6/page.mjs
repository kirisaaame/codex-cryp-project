import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from '@playwright/test';
import { playOne } from '../e2e/actions.mjs';
import { capture, observe, view } from './page-observer.mjs';
import { ordinaryRoom, saveStartup } from './ordinary.mjs';
import { missingCerts } from './missing-certs.mjs';
import { revision } from '../s5/evidence.mjs';
import { assess, negatives } from './page-check.mjs';
import { roomFormat } from '../room-shutdown.mjs';

const cwd = resolve(process.argv[2] ?? '.');
const load = file => import(pathToFileURL(join(cwd, file)));
const { serveStatic } = await load('server/static.mjs');
const { withFirefox } = await load('prototypes/quic-echo/firefox.mjs');
const run = 'B163-' + randomBytes(10).toString('hex');
const holdStale = process.argv[3] === '--hold-stale';
const rooms = [];
if (process.argv.length > (holdStale ? 4 : 3)) throw new Error('Usage: page.mjs [checkout [--hold-stale]]');
let step = 'static listen';
function check(ok) { if (!ok) throw new Error('page condition'); }
async function submit(page) {
  await page.fill('#player-name', '联调');
  await page.click('#room-form button[type=submit]');
}
async function create(page) {
  await page.click('#room-button');
  await submit(page);
}
async function duel(host) {
  await create(host);
  await expect(host.locator('#phase-pill')).toHaveText('等待准备');
  const popup = host.context().waitForEvent('page');
  await host.click('#invite-peer');
  const peer = await popup;
  await submit(peer);
  for (const p of [host, peer]) await p.click('#ready-player');
  await host.click('#start-battle');
  for (const p of [host, peer]) await expect(p.locator('#phase-pill')).toHaveText('玩家行动');
  return peer;
}

async function synchronized(pages, revision) {
  for (const p of pages) {
    await expect.poll(async () => {
      const { connected, busy, snapshot } = await view(p);
      return connected && !busy && snapshot?.revision === revision;
    }).toBe(true);
  }
  return Promise.all(pages.map(async p => (await view(p)).snapshot));
}

async function offlineProbe(browser) {
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const counts = await observe(context, cwd, run);
  try {
    const host = await context.newPage();
    await host.goto('https://localhost:3000');
    await expect(host.locator('#transport-tag')).toContainText('QUIC');
    step = 'offline';
    await create(host);
    await host.waitForFunction(() => window.b16.sessions[0]?.rows.some(r => r.event === 'failed'));
    const offline = await capture(host);
    check(!(await view(host)).connected && offline.summary.connection.status === 'failed');
    return { offline, counts };
  } finally { await context.close(); }
}

async function exercise(browser, probe) {
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const counts = await observe(context, cwd, run);
  const seen = new Set();
  let room;
  try {
    const host = await context.newPage();
    await host.goto('https://localhost:3000');
    await expect(host.locator('#transport-tag')).toContainText('QUIC');
    step = 'first game';
    room = await ordinaryRoom(cwd, rooms, { seen });
    const peer = await duel(host);
    const pages = [host, peer], invite = peer.url();
    const views = [await synchronized(pages, 5)];
    step = 'missing certificates';
    const startup = await missingCerts(cwd, room.legacy);
    const control = await synchronized(pages, 5);
    for (let i = 1; i <= 2; i++) {
      step = 'play ' + i;
      check(await playOne(host));
      views.push(await synchronized(pages, 5 + i));
      await host.waitForFunction(n => window.b16.sessions.at(-1).rows.filter(r => r.event === 'animation').length >= n, i);
    }
    step = 'Ctrl+C';
    const first = await room.stop();
    for (const p of pages) {
      await expect(p.locator('#phase-pill')).toHaveText('连接已断开');
      await expect(p.locator('#end-turn')).toBeDisabled();
    }
    const clients = await Promise.all(pages.map(capture));
    const end = await Promise.all(pages.map(view));
    await peer.close();
    step = 'same port restart';
    room = await ordinaryRoom(cwd, rooms, { seen });
    const stale = await context.newPage();
    await stale.goto(invite);
    await submit(stale);
    await expect(stale.locator('#notice-text')).toContainText('未找到房间');
    const old = await capture(stale);
    // Default: close immediately. The control keeps an unbound, responsive
    // QUIC peer alive without client FIN until this same instance stops.
    if (!holdStale) await stale.close();
    step = 'second game';
    const other = await duel(host);
    const opening = await synchronized([host, other], 5);
    const current = await capture(host);
    const teammate = await capture(other);
    step = 'cancel';
    await host.click('#leave-game');
    await host.click('button.button[data-close="leave-dialog"]');
    const cancelled = await synchronized([host, other], 5);
    const after = await capture(host);
    step = 'leave';
    await host.click('#leave-game');
    const before = performance.now();
    await host.click('#confirm-leave');
    await expect(host.locator('#notice-text')).toContainText('已离开', { timeout: 3000 });
    const left = await view(host);
    const elapsed = Math.ceil(performance.now() - before);
    check(!left.connected && !left.snapshot && !left.busy && elapsed <= 3000);
    await expect(other.locator('#phase-pill')).toHaveText('战斗中止');
    const exit = await capture(host);
    // Keep one bound client through shutdown so this generation has an
    // unambiguous resource count, independent of disconnect timing.
    const second = await room.stop();
    await other.close();
    step = 'correlation';
    for (const key of Object.keys(counts)) counts[key] += probe.counts[key];
    const data = { run, first, second, format: roomFormat(cwd), offline: probe.offline, control, views, clients, end, old, opening, current,
      teammate, after, cancelled, exit, elapsed, counts };
    const result = assess(data);
    const rejected = negatives(data);
    const steps = result.sessions.find(s => s.alias === 'C3').steps;
    if (holdStale) {
      const order = ['stop_ready', 'unjoined_stop', 'fin_pending', 'fin', 'disconnected', 'udp', 'closed'];
      check(!steps.includes('input_eof') && !steps.includes('input_reset') && !steps.includes('drain_limit') &&
        order.every((s, i) => steps.includes(s) && steps.indexOf(s) === steps.lastIndexOf(s) &&
          (!i || steps.indexOf(s) > steps.indexOf(order[i - 1]))));
    }
    return { result, rejected, startup, counts, staleMode: holdStale ? 'held' : 'closed' };
  } finally {
    await Promise.all([context.close(), room?.stop()]);
  }
}

const path = join('artifacts', 'b163', run);
let close, report, listenFailure;
try {
  close = await serveStatic();
  step = 'entry';
  // Firefox can continue a timed-out HTTP/3 handshake in the background.
  // Isolate that failure. The same host page spans the two real games below.
  let probe;
  await withFirefox(async browser => { probe = await offlineProbe(browser); });
  await withFirefox(async browser => {
    const evidence = await exercise(browser, probe);
    report = { run, candidate: revision(cwd), observer: revision('.'), firefox: browser.version(),
      node: process.versions.node, platform: process.platform, ...evidence };
  });
} catch (error) {
  if (!close) listenFailure = error.code === 'EADDRINUSE' ? 'address_in_use' : 'listen_failed';
  const reason = error.code === 'ROOM_READY_TIMEOUT' ? error.code :
    /^(B163: |S6 evidence: |Room evidence: )/.test(error.message) ? error.message : error.name;
  console.error('B-16.3 failed:', run, new Date().toISOString(), step, reason,
    error.stack?.match(/tests[\\/]s6[\\/][\w.-]+:\d+/g)?.slice(0, 3));
  process.exitCode = 1;
} finally {
  await close?.();
  const evidence = { run, candidate: report?.candidate ?? revision(cwd), observer: report?.observer ?? revision('.'),
    staleMode: holdStale ? 'held' : 'closed', listenFailure, rooms };
  if (!await saveStartup(path, evidence)) {
    console.error('B-16.3 port release failed', run);
    process.exitCode = 1;
  }
}
if (!process.exitCode && report) {
  await writeFile(join(path, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ run, staleMode: report.staleMode,
    steps: report.result.sessions.find(s => s.alias === 'C3').steps, counts: report.counts, startup: report.startup,
    negatives: report.rejected.length, shutdown: report.result.shutdown, exit: report.result.exit }));
}
