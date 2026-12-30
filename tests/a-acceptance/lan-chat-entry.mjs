// Real HTTPS, real Rust admission and two isolated browser contexts.
// Only the target module is mapped to the dynamic loopback port.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { certs } from '../../server/loopback-https.mjs';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { startLanChatChild } from '../../server/lan/chat-child.mjs';
import { createChatEntry } from '../../server/lan/chat-entry.mjs';
import { cookieName } from '../../server/lan/access.mjs';
import { requestSeat } from '../../server/lan/browser.mjs';
import { expect } from '@playwright/test';
import { pageRound } from './lan-chat-page.mjs';
import { enterGame, launchRoom, waitForLobbyReturn } from '../../server/lan/room.mjs';
import { connect } from '../b19/two-rooms.mjs';

const pem = name => readFileSync(new URL(name + '.pem', certs));
const ca = pem('ca').toString();
const key = pem('server-key'), cert = pem('server');
let stage = 'prepare';
async function verify(locked, ui = false) {
  const code = randomBytes(22).toString('base64url');
  const password = locked ? randomBytes(8).toString('hex') : '';
  const seats = [];
  let child, entry;
  const server = createServer({ key, cert, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' },
    (req, res) => entry ? entry.handle(req, res) : res.writeHead(403).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const origin = 'https://localhost:' + port;
  try {
    child = await startLanChatChild({ address: '127.0.0.1', testPagePort: port, ca,
      quic: { key, cert }, onJoined({ seat }) { entry.joined(seat); seats.push(seat); } });
    entry = await createChatEntry({ origin, peerAllowed: p => p === '127.0.0.1',
      hostPeer: '127.0.0.1', code, password, child });
    stage = 'unpublished';
    const claim = (pass, invite = code) => requestSeat(origin, ca, invite, pass, 'lan-chat');
    assert.equal((await claim(password)).error, 'INVALID_CODE');
    await withFirefox(async browser => {
      async function player(value, role, target) {
        const page = await browser.newPage();
        await page.context().addCookies([{ name: cookieName, value, url: origin,
          secure: true, httpOnly: true, sameSite: 'Strict' }]);
        const url = 'https://localhost:' + child.port + '/game-chat';
        await page.route(origin + '/transport/lan-target.mjs', route => route.fulfill({
          contentType: 'text/javascript', body: 'export function lanTarget(){return ' + JSON.stringify(url) + '}',
        }));
        stage = role + ' page';
        const root = await page.goto(origin);
        assert.ok(root.ok() && root.headers()['content-security-policy'].includes(new URL(url).origin));
        stage = role + ' capability';
        const health = await page.evaluate(() => fetch('/api/health').then(r => r.json()));
        assert.equal(health.mode, 'lan-chat');
        assert.equal(health.role, role);
        assert.equal(health.chat, true);
        stage = role + ' unauthorized requests';
        assert.ok(await page.evaluate(async () => {
          if (document.cookie) return false;
          for (const [path, options] of [['/api/lan/ticket', {}],
            ['/api/lan/ticket?extra', { method: 'POST' }],
            ['/api/lan/ticket', { method: 'POST', body: 'extra' }],
            ['/api/lan/ticket', { method: 'POST', credentials: 'omit' }]]) {
            if ((await fetch(path, options)).status !== 403) return false;
          }
          return true;
        }));
        stage = role + ' connect';
        if (ui) {
          await enterGame(page, { room: target, code, locked, chat: true });
          const id = await page.evaluate(async () => (await import('/game/view.mjs')).state.snapshot.room_id);
          for (let i = 0; i < 150 && seats.length < (target ? 2 : 1); i++) await sleep(20);
          assert.ok(id && (!target || id === target));
          if (!target) {
            await page.click('#invite-peer');
            assert.ok(await page.inputValue('#lan-invite') === code);
            await page.keyboard.press('Escape');
          }
          return { page, id };
        }
        await page.evaluate(connect, true);
        stage = role + ' join';
        const call = (op, arg) => page.evaluate(([op, arg]) => window.peer[op](arg), [op, arg]);
        const id = await call('join', target);
        for (let i = 0; i < 150 && seats.length < (target ? 2 : 1); i++) await sleep(20);
        assert.ok(id && (!target || id === target));
        stage = role + ' reuse';
        assert.equal(await page.evaluate(async () =>
          (await fetch('/api/lan/ticket', { method: 'POST' })).status), 403);
        return { id, call };
      }
      stage = 'host';
      const host = await player(entry.hostToken, 'create', null);
      assert.ok(child.publishedRoom() === host.id && seats.join() === '1');
      stage = 'guest authentication';
      assert.equal((await requestSeat(origin, ca, code, password)).error, 'CHAT_MODE');
      if (locked) {
        assert.equal((await claim('')).error, 'NEED_PASSWORD');
        assert.equal((await claim('wrong')).error, 'WRONG_PASSWORD');
      }
      assert.equal((await claim(password, 'wrong')).error, 'INVALID_CODE');
      const grant = await claim(password);
      assert.ok(!grant.error && grant.room === host.id && grant.mode === 'lan-chat');
      assert.equal((await claim(password)).error, 'RESERVED');
      stage = 'guest';
      const guest = await player(grant.token, 'join', grant.room);
      assert.ok(seats.join() === '1,2' && child.publishedRoom() === null);
      assert.equal((await claim(password)).error, 'INVALID_CODE');
      if (ui) {
        await pageRound(host.page, guest.page, code, password, host.id, s => { stage = s; });
        stage = 'LAN-only scene and lobby navigation';
        const returning = waitForLobbyReturn(host.page);
        await host.page.click('[data-scene="forged_value"]');
        await expect(host.page.locator('#scene-dialog .dialog-warning')).toContainText('本机练习');
        await expect(host.page.locator('#start-scene')).toHaveCount(0);
        await host.page.keyboard.press('Escape');
        await guest.page.close();
        const back = host.page.locator('#return-to-lobby');
        await expect(back).toHaveText('返回联机大厅', { timeout: 15000 });
        await expect(host.page.locator('#new-demo')).toHaveCount(0);
        await back.evaluate(button => button.click());
        await expect(back).toBeEnabled();
        await back.click();
        assert.equal(await returning, true);
        return;
      }
      const pair = [host.call, guest.call];
      const both = (op, arg) => Promise.all(pair.map(run => run(op, arg)));
      stage = 'battle';
      for (const side of pair) await side('ready');
      await host.call('start');
      let previous;
      for (const closer of [0, 1]) {
        stage = 'handshake';
        await both('open');
        await Promise.all([pair[0]('bind', 'initiator'), pair[1]('bind', 'responder')]);
        for (const n of [1, 2, 3]) await Promise.all([pair[(n - 1) % 2]('write', n), pair[n % 2]('read', n)]);
        const [a, b] = await both('digest');
        assert.ok(a && a === b && a !== previous);
        previous = a;
        stage = 'delivery';
        for (const seq of [1, 2]) for (const sender of [0, 1]) {
          const text = seq === 2 ? '联调' + sender : undefined;
          await Promise.all([pair[sender]('send', { seq, digest: a, text }),
            pair[1 - sender]('receive', { seq, text })]);
        }
        await both('sync');
        stage = 'close chat';
        await Promise.all([pair[closer]('finish', true), pair[1 - closer]('finish', false)]);
        await both('sync');
      }
      stage = 'shutdown';
      entry.close();
      await child.close();
      assert.deepEqual(await both('shutdown'), [true, true]);
    });
    console.log(JSON.stringify(ui ? { ui, locked, joined: seats.length, messages: 2, playAfterClose: true }
      : { locked, joined: seats.length, generations: 2, texts: 4, closed: 2 }));
  } finally {
    entry?.close();
    server.close();
    server.closeAllConnections();
    await child?.close();
  }
}

try {
  stage = 'offline form';
  for (const preferTemporary of [false, true]) {
    await launchRoom({ headless: true, preferTemporary, prepareChat() { throw new Error(); }, async onForm(page) {
      assert.equal(await page.isChecked('#temporary'), preferTemporary);
      await expect(page.locator('#permission')).toContainText('Rust UDP 3444');
      if (preferTemporary) {
        await expect(page.locator('#permission')).toContainText('本机偏好');
        await page.uncheck('#temporary');
      }
      await page.click('#join');
      await expect(page.locator('#permission')).toBeHidden();
      await page.click('#host');
      assert.equal(await page.isChecked('#temporary'), false);
      await page.close();
    } });
  }
  for (const ui of [true, false]) for (const locked of [false, true]) await verify(locked, ui);
} catch (err) {
  console.error('LAN entry failed at ' + stage, err.stack?.match(/lan-chat-entry\.mjs:\d+/g)?.slice(0, 2));
  process.exitCode = 1;
}
