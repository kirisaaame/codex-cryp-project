import { withFirefox } from './firefox.mjs';
import { origin } from './serve.mjs';

await withFirefox(async browser => {
  const page = await browser.newPage();
  await page.goto(origin + (process.argv.includes('--frames') ? '/frames' : ''));
  await page.waitForEvent('close', { timeout: 0 });
}, { headless: false });
