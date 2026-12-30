// #43. Uses only a local WS demo and disposable Firefox contexts.
// Do not log locator exceptions, room data, card names, identities or messages.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Usage: node tests/a-acceptance/chat-guides.mjs <prepared checkout>
if (process.argv.length !== 3) throw Error('Expected a candidate checkout');
process.chdir(resolve(process.argv[2]));
process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
const local = path => import(pathToFileURL(resolve(path)));
const { createApp } = await local('server/index.mjs');
const { withFirefox } = await local('prototypes/quic-echo/firefox.mjs');
const { expect } = createRequire(resolve('package.json'))('@playwright/test');
const app = await createApp({ port: 0 });
const expected = ['cert', 'dedup', 'forged', 'transit', 'hybrid', 'handshake', 'fingerprint', 'order', 'expired', 'rate'];
const titles = ['证书', '重复出牌', '伪报伤害', '途中篡改', 'AES-GCM', 'Noise XX', '指纹核验', '重放与断档', '过期标记', '发送限速'];
try {
  await withFirefox(async browser => {
    for (const [width, height] of [[1440, 1000], [1366, 768], [960, 640]]) {
      const p = await browser.newPage({ viewport: { width, height } });
      p.setDefaultTimeout(4400);
      const row = { width, height, errors: 0, guides: 0, scenes: 0, failures: [] };
      const check = (ok, code) => { if (!ok) row.failures.push(code); };
      const show = p.locator('#guide-overlay');
      const panel = p.locator('#flow-panel');
      const button = p.locator('[data-toggle="flow"]');
      const selected = () => p.locator('#selection-bar').isVisible();
      const confirm = () => p.locator('#confirm-card').isEnabled();
      p.on('pageerror', () => row.errors++);
      try {
        row.step = 'navigate';
        await p.goto(app.url);
        await expect(p.locator('[data-guide]')).toHaveCount(10);
        row.drawer = await button.isVisible();
        if (row.drawer) await button.click();
        row.ratio = await panel.evaluate(el => Math.round(el.getBoundingClientRect().width * 100 / innerWidth));
        row.scroll = await panel.evaluate(el => ['scroll', 'auto'].includes(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight);
        check(row.drawer ? width === 960 : width > 960 && row.scroll && row.ratio >= 45 && row.ratio <= 55, 'layout');
        if (row.drawer) await button.click();
        for (const [i, key] of expected.entries()) {
          row.step = 'guide-' + (i + 1);
          const el = p.locator('[data-guide="' + key + '"]');
          await el.focus();
          await p.keyboard.press('Enter');
          await expect(show).toBeVisible();
          await expect(p.locator('#guide-title')).toContainText(titles[i]);
          await expect(p.locator('#guide-close')).toBeFocused();
          if (key === 'hybrid') await expect(p.locator('.guide-chapter')).toHaveCount(4);
          await p.keyboard.press('Shift+Tab');
          await expect(p.locator('#guide-back')).toBeFocused();
          await p.keyboard.press('Tab');
          await expect(p.locator('#guide-close')).toBeFocused();
          await p.keyboard.press('Escape');
          await expect(show).toBeHidden();
          await expect(el).toBeFocused();
          row.guides++;
        }
        row.step = 'originals';
        for (const id of ['cert', 'duplicate_request', 'forged_value']) {
          await p.click('[data-scene="' + id + '"]');
          await expect(p.locator('#scene-dialog')).toBeVisible();
          await p.keyboard.press('Escape');
          await expect(p.locator('#scene-dialog')).toBeHidden();
          row.scenes++;
        }
        row.step = 'game';
        await p.click('#quick-start');
        await expect(p.locator('#phase-pill')).toHaveText('玩家行动');
        const rev = () => p.evaluate(async () => (await import('/game/view.mjs')).state.snapshot.revision);
        const original = await rev();
        if (row.drawer) await button.click();
        await p.selectOption('#animation-speed', '2');
        await p.click('#pause-animation');
        await p.click('[data-chat-node="encrypt"]');
        const node = p.locator('[data-chat-node="encrypt"]');
        const aes = p.locator('#open-aes-guide');
        await aes.click();
        await expect(show).toBeVisible();
        await p.keyboard.press('Escape');
        await expect(aes).toBeFocused();
        check(await node.getAttribute('aria-pressed') === 'true', 'selection-lost');
        check(await p.inputValue('#animation-speed') === '2' && await p.locator('#pause-animation').getAttribute('aria-label') === '继续动画', 'playback-lost');
        if (row.drawer) await button.click();
        for (const path of ['back', 'escape']) {
          row.step = 'return-' + path;
          if (!await selected()) {
            await p.locator('.card:enabled').first().click();
            await p.locator('.targetable:not([disabled])').first().click();
          }
          if (!await selected() || !await confirm()) throw Error('precondition');
          const entry = p.locator('[data-guide="hybrid"]');
          await entry.focus();
          await p.keyboard.press('Enter');
          await expect(show).toBeVisible();
          if (path === 'back') await p.click('#guide-back');
          else await p.keyboard.press('Escape');
          await expect(show).toBeHidden();
          await expect(entry).toBeFocused();
          row[path] = await selected() && await confirm();
          check(row[path], path + '-cancelled-selection');
          check(await rev() === original, 'unexpected-commit');
        }
        if (row.escape) {
          row.step = 'cancel-selection';
          await p.keyboard.press('Escape');
          await expect(p.locator('#selection-bar')).toBeHidden();
          check(await rev() === original, 'unexpected-commit');
        }
        row.step = 'done';
      } catch (err) { row.failures.push(err.name); }
      finally { await p.close(); }
      console.log(JSON.stringify(row));
      if (row.errors || row.failures.length) process.exitCode = 1;
    }
  });
} finally { await app.close(); }
