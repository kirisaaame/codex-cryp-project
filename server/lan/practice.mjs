import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../index.mjs';
import { attachLocalLesson } from './local-lesson.mjs';

// Local practice uses the loopback Node service so the experiment picker works.
export async function practice({ headless = false, onReady } = {}) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
  const { firefox } = await import('playwright');
  const app = await createApp({ port: 0 });
  let browser;
  try {
    browser = await firefox.launch({ headless });
    const page = await browser.newPage({ viewport: headless ? { width: 1440, height: 920 } : null });
    await page.goto(app.url);
    await attachLocalLesson(page);
    await page.click('#quick-start');
    await page.locator('#phase-pill').filter({ hasText: '玩家行动' }).waitFor({ timeout: 15000 });
    await page.evaluate(() => { document.title = '单人 · AI 队友 | SecureGameLink'; });
    const closed = page.waitForEvent('close', { timeout: 0 });
    await onReady?.(page);
    await closed;
  } finally {
    try { await browser?.close(); }
    finally { await app.close(); }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  practice().catch(() => {
    console.error('无法启动本机练习。请检查 Node.js 22+、OpenSSL、npm ci 和 npm run lan:setup。');
    process.exitCode = 1;
  });
}
