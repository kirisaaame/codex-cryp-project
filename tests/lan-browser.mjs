// Explicit test only. Bind an ephemeral port on the selected adapter for this run.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { serveLan } from '../server/lan/host.mjs';
import { withPlayer } from '../server/lan/browser.mjs';
process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
const { expect } = await import('@playwright/test');
const { playOne } = await import('./e2e/actions.mjs');
const { checkRejectedUpgrade } = await import('./e2e/socket-failure.mjs');

const { app, invitation } = await serveLan(process.argv[2], 0);
const errors = [];
async function checkPlayer(page) {
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => errors.push(e.message));
  await expect(page.locator('#transport-tag')).toContainText('局域网 WSS');
  assert.equal(await page.evaluate(() => isSecureContext), true);
  assert.equal(await page.evaluate(() => document.cookie), '');
  const health = await page.evaluate(async () => (await fetch('/api/health')).json());
  assert.equal(health.transport, 'wss');
  assert.equal(health.mode, 'lan');
  assert.equal(JSON.stringify(health).includes(invitation.token), false);
}

try {
  assert.equal(app.server.address().address, new URL(app.url).hostname);
  assert.equal(JSON.stringify(invitation).includes('PRIVATE KEY'), false);
  const stale = { ...invitation, token: '00'.repeat(32) };
  await assert.rejects(withPlayer(stale, async () => assert.fail('unexpected access')), /邀请失效/);
  console.log('Invalid invitation rejected.');
  await withPlayer(invitation, async host => {
    await checkPlayer(host);
    await host.click('#room-button');
    await host.fill('#player-name', '房主');
    await host.click('#room-form button[type=submit]');
    await host.click('#invite-peer');
    await expect(host.locator('#lan-dialog')).toBeVisible();
    const link = await host.inputValue('#lan-invite');
    assert.ok(link.startsWith(app.url + '/?room='));
    assert.equal(link.includes(invitation.token), false);
    await host.click('#lan-dialog .button[data-close]');
    await withPlayer(JSON.parse(JSON.stringify(invitation)), async peer => {
      await checkPlayer(peer);
      await peer.click('#room-button');
      await peer.fill('#player-name', '队友');
      await peer.getByText('加入房间', { exact: true }).click();
      await peer.fill('#room-id-input', link.replace(app.url, 'https://192.168.0.1:65535'));
      await peer.click('#room-form button[type=submit]');
      await expect(peer.locator('#room-id-input')).toHaveJSProperty('validationMessage', '请使用当前房主生成的邀请链接。');
      await peer.fill('#room-id-input', link);
      await peer.click('#room-form button[type=submit]');
      // Joining and each ready update redraw both sets of controls. Check the
      // actual acknowledgements before clicking the next freshly rendered button.
      await expect(host.locator('#peer-name')).toContainText('队友');
      await expect(peer.locator('#peer-name')).toContainText('房主');
      for (const [player, rev] of [[host, 3], [peer, 4]]) {
        const ready = player.locator('#ready-player');
        await expect(ready).toHaveText('准备');
        await ready.click();
        await expect(ready).toHaveText('取消准备');
        for (const p of [host, peer]) await expect(p.locator('#revision-label')).toContainText('REV ' + rev + ' ·');
      }
      await expect(host.locator('#start-battle')).toBeEnabled();
      await host.click('#start-battle');
      for (const p of [host, peer]) await expect(p.locator('#phase-pill')).toHaveText('玩家行动');
      for (const page of [host, peer]) {
        await expect(page.locator('#connection-mode')).toHaveText('局域网 WSS · TLS 1.3');
        await expect(page.locator('#connection-status')).toHaveText('连接就绪');
      }
      assert.equal(app.game.rooms.size, 1);
      const room = () => [...app.game.rooms.values()][0];
      const cards = page => page.locator('[data-card]').evaluateAll(els => els.map(e => e.dataset.card));
      const own = await cards(host), theirs = await cards(peer);
      assert.ok(own.length && theirs.length && !own.some(id => theirs.includes(id)));
      for (const [actor, other] of [[host, peer], [peer, host]]) {
        const rev = room().revision;
        assert.ok(await playOne(actor));
        assert.equal(room().revision, rev + 1);
        await expect(other.locator('#revision-label')).toHaveText(await actor.locator('#revision-label').innerText());
        await expect(other.locator('#enemy-hp-label')).toHaveText(await actor.locator('#enemy-hp-label').innerText());
      }
      await host.click('#end-turn');
      await peer.click('#end-turn');
      for (const page of [host, peer]) await expect(page.locator('#round-label')).toContainText('第 2 回合');
      assert.equal(app.game.clients.size, 2);
      console.log('Two Firefox processes joined over WSS, played both hands and synchronized round 2.');
    });
    await expect(host.locator('#phase-pill')).toHaveText('战斗中止');
    await host.context().clearCookies();
    const access = await host.evaluate(async () => {
      const response = await fetch('/api/health');
      const asset = await fetch('/protocol/schema.mjs', { cache: 'no-store' });
      const upgraded = await new Promise(resolve => {
        const socket = new WebSocket('wss://' + location.host + '/socket');
        socket.onerror = () => resolve(false);
        socket.onopen = () => { socket.close(); resolve(true); };
      });
      return { status: response.status, assetStatus: asset.status, upgraded };
    });
    assert.deepEqual(access, { status: 403, assetStatus: 403, upgraded: false });
    assert.deepEqual(errors, []);
    console.log('Peer disconnect aborted the battle. Missing invitation blocked on health, static modules and WSS.');
  });
  await withPlayer(invitation, async page => {
    await checkPlayer(page);
    await checkRejectedUpgrade(page, app.server);
    await expect(page.locator('#connection-mode')).toHaveText('局域网 WSS · TLS 1.3');
    assert.deepEqual(errors, []);
    console.log('Rejected WSS upgrade displayed and exported as an undetermined failure.');
  });
} finally {
  await app.close();
}
