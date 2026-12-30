// Run serially in a disposable Windows release directory. No LAN traffic or elevation.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { readdirSync, mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { openLog } from '../../server/desktop/log.mjs';
import { desktop } from '../../server/desktop/start.mjs';
import { playOne } from '../e2e/actions.mjs';

const options = { headless: true, report() {} };
const logRoot = mkdtempSync(join(tmpdir(), 'sgl-rotation-'));
try {
  const fixed = join(logRoot, 'experiment');
  mkdirSync(fixed);
  writeFileSync(join(fixed, 'samples.jsonl'), 'keep');
  for (let i = 0; i < 21; i++) {
    const dir = join(logRoot, 'desk-' + randomUUID());
    mkdirSync(dir);
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({run_id: basename(dir), event:'stopped'}) + '\n');
    utimesSync(dir, 1, 1);
  }
  const { record, run_id } = openLog(logRoot);
  writeFileSync(join(logRoot, run_id, 'events.jsonl'), '');
  assert.throws(() => record('ready'), /interrupted/);
  assert.throws(() => record('unlisted'), /Unknown/);
  assert.equal(readFileSync(join(fixed, 'samples.jsonl'), 'utf8'), 'keep');
  assert.throws(() => openLog(join(fixed, 'samples.jsonl')));
  assert.equal(readdirSync(logRoot).length, 21);
} finally { rmSync(logRoot, { recursive: true }); }
console.log('PASS log rotation, evidence isolation, bad log target and event rejection');

async function bind(udp, host) {
  const server = udp ? createSocket(host === '::1' ? 'udp6' : 'udp4') : createServer();
  const listening = once(server, 'listening');
  if (udp) server.bind(4433, host);
  else server.listen(3000, host);
  await listening;
  return server;
}
async function release(server) {
  const closing = once(server, 'close');
  server.close();
  await closing;
}
async function rebound() {
  for (const host of ['127.0.0.1', '::1']) {
    for (const udp of [false, true]) await release(await bind(udp, host));
  }
}
for (const udp of [false, true]) {
  const owner = await bind(udp, '127.0.0.1');
  try {
    await assert.rejects(desktop(options), udp ? /UDP 4433/ : /TCP 3000/);
    assert.equal(owner.address().port, udp ? 4433 : 3000);
  } finally { await release(owner); }
  await rebound();
}
console.log('PASS TCP/UDP occupied, original listeners preserved, IPv4/IPv6 rebound');

const snapshot = p => p.evaluate(async () => (await import('/game/view.mjs')).state.snapshot);
let step;
async function demo(pair, onReady) {
  let id;
  try {
    id = await desktop({ ...options, pair, async onReady(pages) {
      for (const p of pages) {
        p.setDefaultTimeout(12000);
        await expect(p.locator('#transport-tag')).toContainText('QUIC');
        await expect(p.locator('#link-lesson')).toHaveCount(1);
      }
      await onReady(...pages);
    } });
  } catch (e) {
    console.error('Failed at', step, e.message, e.cause?.name, e.cause?.stack?.match(/desktop\.mjs:\d+/g));
    throw new Error('Release demonstration failed');
  }
  const records = readFileSync(join('local-data/desktop', id, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.map(r => r.event), ['start','certificates','https','room','browser','ready','closing','stopped']);
  assert.ok(records.every((r, i) => r.run_id === id && r.seq === i &&
    Object.keys(r).join() === 'run_id,seq,event,elapsed_ms'));
  assert.ok(!existsSync('local-data/certs/quic/ca-key.pem'));
  await rebound();
}

step = 'solo';
await demo(false, async page => {
  await page.click('#quick-start');
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(page.locator('#peer-name')).toContainText('AI');
  assert.ok(await playOne(page));
  await page.context().browser().close();
});
console.log('PASS QUIC AI, play, browser shutdown, no CA signing key, redacted log, rebind');
step = 'pair';
await demo(true, async (host, guest) => {
  for (const page of [host, guest]) {
    await page.click('#room-button');
    await page.check('#chat-entry-input');
    if (page === guest) {
      await page.check('#room-form input[value=join]');
      await page.fill('#room-id-input', (await snapshot(host)).room_id);
    }
    await page.click('#room-form button[type=submit]');
    await expect(page.locator('#phase-pill')).toHaveText('等待准备');
  }
  step = 'battle';
  for (const p of [host, guest]) await p.click('#ready-player');
  await host.click('#start-battle');
  for (const p of [host, guest]) await expect(p.locator('#phase-pill')).toHaveText('玩家行动');
  assert.ok(await playOne(host));
  await expect.poll(async () => (await snapshot(guest)).revision).toBe(6);
  assert.equal((await snapshot(host)).revision, 6);
  step = 'export';
  const file = host.waitForEvent('download');
  await host.click('#export-events');
  const exportFile = await file;
  try {
    const data = JSON.parse(readFileSync(await exportFile.path(), 'utf8'));
    assert.equal(data.connection.status, 'ready');
  } finally { await exportFile.delete(); }
  step = 'chat';
  const pages = [host, guest];
  for (const page of pages) await page.click('#chat-open');
  for (const page of pages) await expect(page.locator('#chat-verify')).toBeEnabled({ timeout: 16500 });
  const fingerprint = async p => (await p.locator('#chat-fingerprint').textContent()).replace(/[\s:]/g, '').toLowerCase();
  const [a, b] = await Promise.all(pages.map(fingerprint));
  assert.ok(a === b && /^[0-9a-f]{64}$/.test(a));
  for (const page of pages) {
    await page.fill('#chat-fingerprint-input', page === host ? b : a);
    await page.click('#chat-verify');
  }
  for (const p of pages) await expect(p.locator('#chat-text')).toBeEnabled();
  await host.fill('#chat-text', '准备');
  await host.click('#chat-send');
  await expect(guest.locator('.chat-message p')).toHaveText('准备');
  step = 'finish';
  const opening = await snapshot(host);
  for (let r = 0; r < 24; r++) {
    const before = await snapshot(host);
    if (before.phase === 'Victory') break;
    assert.equal(before.phase, 'PlayerPhase');
    for (const p of pages) {
      const s = await snapshot(p);
      const me = s.players.find(player => player.player_id === s.viewer_player_id);
      if (s.phase !== 'PlayerPhase' || !me.hp || me.ended_turn || s.round !== before.round) continue;
      for (let n = 0; n < 10; n++) {
        if (!await playOne(p) || (await snapshot(p)).phase !== 'PlayerPhase') break;
      }
      if ((await snapshot(p)).phase === 'PlayerPhase') await p.click('#end-turn');
    }
    for (const p of pages) await expect.poll(async () => {
      const now = await snapshot(p);
      return now.round !== before.round || now.phase === 'Victory';
    }, { timeout: 15000 }).toBe(true);
  }
  for (const p of pages) await expect(p.locator('#phase-pill')).toHaveText('战斗胜利');
  step = 'restart';
  await host.click('#restart-battle');
  for (const p of pages) {
    await expect(p.locator('#phase-pill')).toHaveText('等待准备');
    await expect(p.locator('.chat-message')).toHaveCount(0);
    await p.click('#ready-player');
  }
  await host.click('#start-battle');
  for (const p of pages) {
    await expect(p.locator('#phase-pill')).toHaveText('玩家行动');
    assert.ok((await snapshot(p)).battle_id !== opening.battle_id);
  }
  await guest.close();
  await expect(host.locator('#transport-tag')).toBeVisible();
  await host.close();
});
console.log('PASS fresh pair, /game-chat, play, REV 6, export, verified chat, victory, restart, both windows closed, rebind');

step = 'interrupt';
const prior = process.listenerCount('SIGINT');
await demo(false, () => { process.emit('SIGINT'); });
assert.equal(process.listenerCount('SIGINT'), prior);
console.log('PASS SIGINT handler, final log, listener removal and port rebind');
