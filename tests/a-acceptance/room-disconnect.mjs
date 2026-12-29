// S6-10/12. Run from a prepared checkout with no server on the project ports.
// Print only fixed stages, error classes, refusal codes and relative durations.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
const local = f => import(pathToFileURL(resolve(f)));
const { firefox, expect } = createRequire(resolve('package.json'))('@playwright/test');
const { startRoom } = await local('tests/s6/room-process.mjs');
const { withFirefox } = await local('prototypes/quic-echo/firefox.mjs');
const { origin, certs } = await local('server/loopback-https.mjs');
const { serveStatic } = await local('server/static.mjs');
const { playOne } = await local('tests/e2e/actions.mjs');

const folder = await mkdtemp(join(tmpdir(), 'a-check-client-'));
const policy = join(folder, 'policies.json');
const ca = fileURLToPath(new URL('ca.pem', certs));
await writeFile(policy, JSON.stringify({ policies: { Certificates: { Install: [ca] } } }), { flag: 'wx' });
const env = { ...process.env, PLAYWRIGHT_FIREFOX_POLICIES_JSON: policy };
delete env.SSLKEYLOGFILE;
const events = new Map();
const clock = () => Math.round(performance.now());

// Timestamp the two relevant server events in one process. Keep room IDs in memory.
function watch(...args) {
  const child = spawn(...args);
  createInterface({ input: child.stdout }).on('line', line => {
    const m = /^event=room_(disconnected|cleaned) room_id=(\S+) (.*)/.exec(line);
    if (m && events.has(m[2])) {
      const r = events.get(m[2]);
      if (m[1] === 'disconnected') r.detected ??= clock();
      else if (m[3].startsWith('cause=expired ')) r.cleaned ??= clock();
    }
  });
  return child;
}

const state = page => page.evaluate(async () => {
  const s = (await import('/game/view.mjs')).state.snapshot;
  return { id: s.room_id, rev: s.revision, phase: s.phase };
});
let step = 'setup', room, stop, server;
const reports = [];

async function match(browser, guestBrowser, kind) {
  step = kind + ' host';
  const host = await browser.newPage();
  await host.goto(origin);
  await expect(host.locator('#transport-tag')).toContainText('QUIC');
  await host.click('#room-button');
  await host.fill('#player-name', '组员甲');
  await host.click('#room-form button[type=submit]');
  await expect(host.locator('#phase-pill')).toHaveText('等待准备');
  const { id } = await state(host);
  step = kind + ' guest';
  const guest = await guestBrowser.newPage();
  const invite = new URL('/', origin);
  invite.searchParams.set('room', id);
  await guest.goto(invite.href);
  await guest.fill('#player-name', '组员乙');
  await guest.click('#room-form button[type=submit]');
  for (const p of [host, guest]) await p.click('#ready-player');
  await host.click('#start-battle');
  for (const p of [host, guest]) await expect(p.locator('#phase-pill')).toHaveText('玩家行动');
  const snapshot = await state(host);
  assert.deepEqual(await state(guest), snapshot);
  events.set(id, {});
  return { host, guest, kind, id, snapshot };
}

async function rejoin(page, id, expired) {
  const code = await page.evaluate(async id => {
    const { createSession } = await import('/transport/session.mjs');
    const { openWebTransport } = await import('/transport/webtransport.mjs');
    const s = createSession(openWebTransport, { onMessage() {}, onActivity() {}, onClose() {}, onError() {} });
    try {
      await s.connect();
      const m = await s.request(s.command('JoinRoom', null, {
        mode: 'join', target_room_id: id, experiment_run_id: null, display_name: '组员丙',
      }));
      return m.payload.status === 'rejected' ? m.payload.code : 'accepted';
    } finally { s.disconnect(); }
  }, id);
  assert.equal(code, expired ? 'ROOM_NOT_FOUND' : 'ROOM_FULL');
  return code;
}

try {
  room = await startRoom(process.cwd(), { spawnRoom: watch });
  stop = await serveStatic();
  server = await firefox.launchServer({
    headless: true, host: '127.0.0.1', env,
    firefoxUserPrefs: { 'network.http.http3.disable_when_third_party_roots_found': false },
  });
  const detached = await firefox.connect(server.wsEndpoint());
  await withFirefox(async browser => {
    const other = await match(browser, browser, 'control');
    const trials = [];
    for (const k of ['close', 'refresh', 'crash']) trials.push(await match(browser, k === 'crash' ? detached : browser, k));
    for (const t of trials) {
      step = t.kind + ' interrupt';
      t.when = clock();
      if (t.kind === 'close') await t.guest.close();
      if (t.kind === 'refresh') await t.guest.reload();
      // Playwright owns this isolated headless instance. The other contexts run in a separate browser.
      if (t.kind === 'crash') {
        await server.kill();
        server = undefined;
        await expect.poll(() => detached.isConnected()).toBe(false);
      }
      step = t.kind + ' abort';
      await expect(t.host.locator('#phase-pill')).toHaveText('战斗中止', { timeout: 45000 });
      await expect(t.host.locator('#end-turn')).toBeDisabled();
      assert.equal((await state(t.host)).phase, 'Aborted');
      step = t.kind + ' refused';
      t.before = await rejoin(t.host, t.id, false);
      assert.deepEqual(await state(other.host), other.snapshot);
    }
    step = 'control play';
    assert.ok(await playOne(other.host));
    await expect.poll(async () => (await state(other.guest)).rev).toBe(other.snapshot.rev + 1);
    for (const t of trials) {
      step = t.kind + ' reclaim';
      const data = events.get(t.id);
      await expect.poll(() => !!data.cleaned, { timeout: 75000 }).toBe(true);
      assert.ok(data.detected >= t.when && data.cleaned >= data.detected);
      // Allow for scheduling and pipe delivery around the 60-second grace period.
      assert.ok(Math.abs(data.cleaned - data.detected - 60000) < 5000);
      const after = await rejoin(t.host, t.id, true);
      reports.push({ kind: t.kind, before: t.before, after,
        detectionMs: data.detected - t.when, cleanupMs: data.cleaned - t.when });
    }
  });
  step = 'shutdown';
  const { lines } = await room.stop();
  room = undefined;
  assert.equal(lines.at(-1), 'event=stopped');
  console.log(JSON.stringify({ reports, otherRoomRevisionDelta: 1, stopped: true }));
} catch (e) {
  console.error('S6 disconnect failed', step, e.name, /room-disconnect\.mjs:(\d+)/.exec(e.stack)?.[1] ?? '');
  process.exitCode = 1;
} finally {
  if (server) await server.close().catch(() => { process.exitCode = 1; });
  await stop?.().catch(() => { process.exitCode = 1; });
  await room?.stop().catch(() => { process.exitCode = 1; });
  await unlink(policy);
  await rmdir(folder);
}
