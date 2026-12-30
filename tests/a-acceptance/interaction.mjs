// Page-only S6-15 and S6-16 probes. Use an isolated browser context for each trial.
// The static mode expects an ordinary room on UDP 4433 and owns TCP 3000.
import { expect } from '@playwright/test';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { serveStatic } from '../../server/static.mjs';
import { origin } from '../../server/loopback-https.mjs';
import { createApp } from '../../server/index.mjs';

const reference = process.argv[2] === 'reference';
if (process.argv.length > 3 || (!reference && process.argv[2] !== 'quic')) {
  throw new Error('Usage: node tests/a-acceptance/interaction.mjs reference|quic');
}
const app = reference ? await createApp({ port: 0 }) : null;
const url = app?.url ?? origin;
const close = app ? () => app.close() : await serveStatic();
const key = 'sgl-settings-v1';
const readSettings = page => page.evaluate(k => localStorage.getItem(k), key);
const cancelSettings = '#settings-dialog .quiet[data-close="settings-dialog"]';
const save = '#settings-form button[type=submit]';
const drawer = '[data-toggle=flow]';
const target = '.targetable:not([disabled])';

async function enter(page) {
  await page.goto(url);
  if (!reference) await expect(page.locator('#transport-tag')).toContainText('QUIC');
  await page.click('#quick-start');
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
}

async function preferences(p, row) {
  await p.goto(url);
  const open = () => p.click('#settings-top');
  const speed = p.locator('#speed-input');
  const active = p.locator('#animation-speed');
  row.step = 'cancel';
  await open();
  await speed.selectOption('2');
  await expect(active).toHaveValue('2');
  await p.click(cancelSettings);
  await expect(active).toHaveValue('1');
  row.cancelRestored = await readSettings(p) === null;
  row.step = 'save';
  await open();
  await speed.selectOption('2');
  await p.click(save);
  const previous = await readSettings(p);
  await p.reload();
  await expect(active).toHaveValue('2');
  row.persisted = JSON.parse(previous).speed === 2;
  row.step = 'restore';
  await open();
  await p.click('#restore-settings');
  await expect(active).toHaveValue('1');
  await p.click(cancelSettings);
  await expect(active).toHaveValue('2');
  row.resetNeedsSave = await readSettings(p) === previous;
  await open();
  await p.click('#restore-settings');
  await p.click(save);
  await p.reload();
  await expect(active).toHaveValue('1');
  row.step = 'read-only';
  const kept = await readSettings(p);
  await p.evaluate(k => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === k) throw new DOMException('Test only', 'QuotaExceededError');
      return original.call(this, name, value);
    };
  }, key);
  await open();
  await speed.selectOption('4');
  await p.click(save);
  await expect(p.locator('#notice-text')).toContainText('无法保存');
  await p.click(cancelSettings);
  await expect(active).toHaveValue('1');
  row.readOnlyHandled = await readSettings(p) === kept;
  row.step = 'corrupt';
  await p.reload();
  await p.evaluate(k => localStorage.setItem(k, '{'), key);
  await p.reload();
  await expect(p.locator('#notice-text')).toContainText('无法读取');
  row.corruptHandled = await active.inputValue() === '1' && await readSettings(p) === '{';
  return row.cancelRestored && row.persisted && row.resetNeedsSave && row.readOnlyHandled && row.corruptHandled;
}

async function layout(page, row, scale) {
  await enter(page);
  row.step = 'scale';
  await page.click('#settings-top');
  await page.locator('#scale-input').fill(String(scale));
  await expect(page.locator('#scale-output')).toHaveText(Math.round(scale * 100) + '%');
  await page.click(save);
  await expect(page.locator('#settings-dialog')).toBeHidden();
  row.scaleSaved = JSON.parse(await readSettings(page)).scale === scale;
  row.step = 'panel';
  const toggle = page.locator(drawer);
  row.drawer = await toggle.isVisible();
  if (row.drawer) await toggle.click();
  await page.locator('#animation-speed').selectOption('2');
  await expect(page.locator('#animation-speed')).toHaveValue('2');
  if (row.drawer) await toggle.click();
  row.step = 'target';
  const card = page.locator('.card:enabled').first();
  await card.click();
  await page.locator(target).first().click();
  await page.click('#cancel-card');
  await card.click();
  await page.locator(target).first().click();
  await page.click('#confirm-card');
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  row.targetUsable = true;
  return row.scaleSaved;
}

// Firefox may still be scrolling the previous target into view after Tab.
// Decide whether to use PageUp/PageDown and check focus on the same stable frame.
async function settledFocus(page, selector) {
  return page.evaluate(async css => {
    const el = document.activeElement;
    const start = performance.now();
    let last, stableSince = start;
    while (performance.now() - start < 1800) {
      await new Promise(requestAnimationFrame);
      if (el !== document.activeElement || !el?.matches(css)) return null;
      const rect = el.getBoundingClientRect();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      if (!last || x !== last.x || y !== last.y) {
        last = { x, y };
        stableSince = performance.now();
        continue;
      }
      if (performance.now() - stableSince < 100) continue;
      const style = getComputedStyle(el);
      const hit = document.elementFromPoint(x, y);
      return {
        edge: y >= innerHeight ? 'PageDown' : y < 0 ? 'PageUp' : null,
        visible: el.matches(':focus-visible') && (parseFloat(style.outlineWidth) > 0 || style.boxShadow !== 'none')
          && !!hit && el.contains(hit),
      };
    }
    throw new Error('Focused control did not settle');
  }, selector);
}

async function keyboard(page, row) {
  // Only Tab and keyboard activation after entering the game. No programmatic focus.
  row.step = 'offline';
  let external = 0;
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(url).origin) return route.continue();
    external++;
    return route.abort();
  });
  await enter(page);
  row.chineseOffline = external === 0 && await page.locator('#end-turn').innerText() === '结束回合';
  row.focusVisible = true;
  async function activate(selector, reverse = false) {
    row.step = selector;
    for (let i = 0; i < 100; i++) {
      await page.keyboard.press(reverse ? 'Shift+Tab' : 'Tab');
      if (!await page.evaluate(css => document.activeElement?.matches(css), selector)) continue;
      let focus = await settledFocus(page, selector);
      if (focus?.edge) {
        row.keyboardScroll = true;
        await page.keyboard.press(focus.edge);
        focus = await settledFocus(page, selector);
      }
      if (focus === null) continue;
      if (!focus.visible) {
        row.focusVisible = false;
        row.missingFocus = selector;
      }
      await page.keyboard.press('Enter');
      return;
    }
    throw new Error('Unreachable control');
  }
  await activate('.card:enabled');
  await activate(target, true);
  await page.keyboard.press('Escape');
  await expect(page.locator('#selection-bar')).toBeHidden();
  await activate('.card:enabled');
  await activate(target, true);
  await activate('#confirm-card');
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  row.keyboardPlay = true;
  await activate(drawer, true);
  await expect(page.locator('#flow-panel')).toHaveClass(/\bopen\b/);
  await page.keyboard.press('Enter');
  await expect(page.locator('#flow-panel')).not.toHaveClass(/\bopen\b/);
  row.drawerExit = true;
  return row.chineseOffline && row.focusVisible;
}

try {
  await withFirefox(async browser => {
    for (const [name, fn, width, height, scale] of [
      ['preferences', preferences], ['default', layout, 1440, 900, 1],
      ['narrow', layout, 960, 640, 1], ['scale125', layout, 1440, 900, 1.25],
      ['scale150', layout, 1440, 900, 1.5], ['keyboard', keyboard, 960, 640],
    ]) {
      const page = await browser.newPage(width ? { viewport: { width, height } } : {});
      page.setDefaultTimeout(4500);
      const row = { name, mode: reference ? 'reference' : 'quic', step: 'load', ok: false };
      try {
        row.ok = await fn(page, row, scale);
        if (row.ok) row.step = 'complete';
      } catch {
        row.interrupted = true;
      } finally {
        await page.close();
      }
      console.log(JSON.stringify(row));
      if (!row.ok) process.exitCode = 1;
    }
  }, { trust: !reference });
} finally {
  await close();
}
