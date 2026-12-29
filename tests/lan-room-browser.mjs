// Run only on a selected private adapter. No invitation file or global CA installation.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { launchRoom } from '../server/lan/room.mjs';
import { joinRoom } from '../server/lan/seat.mjs';
import { selectAddress } from '../server/lan/access.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
const { expect } = await import('@playwright/test');
const { playOne } = await import('./e2e/actions.mjs');
const { address } = selectAddress(process.argv[2]);

function open(onForm, firewall) {
  const ready = Promise.withResolvers();
  const done = launchRoom({ headless: true, port: 0, onForm, firewall, onGame: p => ready.resolve(p) });
  done.catch(ready.reject);
  return { page: ready.promise, done };
}

async function run(locked, previous) {
  const secret = locked ? randomBytes(10).toString('hex') : '';
  let grants = 0;
  const permission = async () => { grants++; throw new Error('DECLINED'); };
  const host = open(async form => {
    await form.selectOption('#address', address);
    if (!locked) {
      await expect(form.locator('#temporary')).toBeChecked();
      await form.click('#submit');
      await expect(form.locator('#msg')).toContainText('未获得 Windows 授权');
      assert.equal(grants, 1);
      await form.uncheck('#temporary');
    } else {
      await expect(form.locator('#temporary')).toBeHidden();
    }
    await form.fill('#password', secret);
    await form.click('#submit');
    await form.waitForFunction(() => document.querySelector('#msg').classList.contains('error') ||
      document.querySelector('#msg').textContent.includes('已进入大厅'), null, { timeout: 22000 });
    assert.equal(await form.locator('#msg').innerText(), '已进入大厅。');
  }, locked ? undefined : permission);
  let peer, guest, page;
  try {
    page = await host.page;
    const code = await page.inputValue('#lan-invite');
    assert.match(code, /^[\w-]{30}$/);
    assert.notEqual(code, previous);
    assert.equal(await page.locator('#lan-copy').innerText(), '复制房间码');
    assert.ok(!page.url().includes(code));
    if (locked) assert.ok(!(await page.content()).includes(secret));
    await page.click('#lan-dialog .button[data-close]');
    await page.click('#room-button');
    await expect(page.locator('#lan-dialog')).toBeVisible();
    assert.equal(await page.inputValue('#lan-invite'), code);
    await page.click('#lan-dialog .button[data-close]');
    await expect(page.locator('#room-dialog')).toBeHidden();
    peer = open(async form => {
      await form.click('#join');
      await expect(form.locator('#temporary')).toBeHidden();
      await expect(form.locator('#password')).toBeHidden();
      await form.fill('#code', code);
      await form.click('#submit');
      if (locked) {
        await expect(form.locator('#password')).toBeVisible();
        await form.fill('#password', 'wrong');
        await form.click('#submit');
        await expect(form.locator('#msg')).toContainText('密码不正确');
        await expect(form.locator('#password')).toHaveValue('');
        assert.equal(await form.inputValue('#code'), code);
        await expect(page.locator('#revision-label')).toContainText('REV 1 ·');
        await expect(page.locator('#peer-name')).toContainText('等待队友');
        await form.fill('#password', secret); await form.click('#submit');
      }
      await form.waitForFunction(() => document.querySelector('#msg').classList.contains('error') ||
        document.querySelector('#msg').textContent.includes('已进入大厅'), null, { timeout: 22000 });
      assert.equal(await form.locator('#msg').innerText(), '已进入大厅。');
    }, permission);
    guest = await peer.page;
    assert.equal(grants, locked ? 0 : 1);
    await expect(page.locator('#peer-name')).toContainText('队友');
    await expect(guest.locator('#peer-name')).toContainText('房主');
    assert.ok(!guest.url().includes(code));
    await guest.click('#room-button');
    await expect(guest.locator('#room-dialog')).toBeHidden();
    await expect(guest.locator('#lan-dialog')).toBeHidden();
    await assert.rejects(joinRoom(code, secret), /FULL/);
    for (const [actor, rev] of [[page, 3], [guest, 4]]) {
      await actor.click('#ready-player');
      for (const p of [page, guest]) await expect(p.locator('#revision-label')).toContainText('REV ' + rev + ' ·');
    }
    await page.click('#start-battle');
    for (const p of [page, guest]) {
      await expect(p.locator('#phase-pill')).toHaveText('玩家行动');
      await expect(p.locator('#connection-mode')).toHaveText('局域网 WSS · TLS 1.3');
      assert.ok(await p.evaluate(() => isSecureContext && !document.cookie));
    }
    await assert.rejects(joinRoom(code, secret), /STARTED/);
    const cards = p => p.locator('[data-card]').evaluateAll(els => els.map(e => e.dataset.card));
    const own = await cards(page), other = await cards(guest);
    assert.ok(own.length && other.length && !own.some(k => other.includes(k)));
    for (const [actor, viewer, rev] of [[page, guest, 6], [guest, page, 7]]) {
      assert.ok(await playOne(actor));
      for (const p of [actor, viewer]) await expect(p.locator('#revision-label')).toContainText('REV ' + rev + ' ·');
      await expect(viewer.locator('#enemy-hp-label')).toHaveText(await actor.locator('#enemy-hp-label').innerText());
    }
    await page.click('#end-turn'); await guest.click('#end-turn');
    for (const p of [page, guest]) await expect(p.locator('#round-label')).toContainText('第 2 回合');
    await guest.close(); await peer.done;
    await expect(page.locator('#phase-pill')).toHaveText('战斗中止');
    console.log(locked ? 'Password required, wrong denied, correct joined.' : 'Code only, no password prompt.');
    console.log('TLS 1.3, hand isolation, full/started, REV +1, round 2, abort passed.');
    return code;
  } finally {
    await guest?.close().catch(() => {});
    await page?.close().catch(() => {});
    await Promise.allSettled([host.done, peer?.done]);
  }
}

const previous = await run(false);
await assert.rejects(joinRoom(previous, '', 500), /UNREACHABLE/);
await run(true, previous);
console.log('Old room unreachable, new code accepted.');
