import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import { createApp } from '../server/index.mjs';

// Public fixtures keep only playback data. Alias UUIDs by first occurrence in each export.
function project({ traces }) {
  const ids = new Map();
  function alias(id) {
    assert.ok(id);
    if (!ids.has(id)) ids.set(id, ids.size + 1);
    return ids.get(id);
  }
  return traces.map(({ command_id, attempt_id, status, code, events }) => ({
    command: alias(command_id), attempt: alias(attempt_id), status, code,
    events: events.map(({ command_id: command, trace_id, node, source, outcome, code, executor }) => {
      assert.equal(command, command_id);
      assert.equal(trace_id, command_id);
      return { node, source, outcome, ...(code && { code }), ...(executor && { executor }) };
    }),
  }));
}

async function capture(page, scenario) {
  if (scenario === 'normal') await page.click('#quick-start');
  else {
    await page.click('[data-scene="' + scenario + '"]');
    await page.click('#start-scene');
  }
  const revision = async () => Number((await page.innerText('#revision-label')).match(/REV (\d+)/)[1]);
  const revisions = [];
  const status = page.locator('#trace-status');
  if (scenario === 'cert') {
    await expect(status).toHaveText('证书验证已拒绝');
    await expect(page.locator('#experiment-strip')).toContainText('DEPTH_ZERO_SELF_SIGNED_CERT');
  } else {
    await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
    const start = await revision();
    if (scenario === 'forged_value') {
      await page.selectOption('#forged-field', 'damage');
      await page.click('#run-forged');
      await expect(status).toHaveText('请求已拒绝');
      await expect(page.locator('#run-forged')).toBeEnabled();
    } else {
      const card = page.locator('.card:enabled').first();
      await card.click();
      if (await card.evaluate(el => el.classList.contains('heal'))) await page.click('#self-target');
      await page.click('#confirm-card');
      await expect(status).toHaveText('操作已确认');
      if (scenario === 'duplicate_request') {
        revisions.push(await revision() - start);
        await page.click('#run-duplicate');
        await expect(status).toHaveText('重复请求已拦截');
      }
    }
    revisions.push(await revision() - start);
  }
  const downloaded = page.waitForEvent('download');
  await page.click('#export-events');
  const data = JSON.parse(await readFile(await (await downloaded).path(), 'utf8'));
  assert.equal(data.scenario, scenario);
  const traces = project(data);
  assert.equal(traces.length, scenario === 'duplicate_request' ? 2 : 1);
  return { scenario, revision_deltas: revisions, traces };
}

const executablePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => p && existsSync(p));
const app = await createApp({ port: 0 });
let browser;
try {
  browser = await chromium.launch({ executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(app.url);
  const captured = [];
  for (const scenario of ['normal', 'cert', 'duplicate_request', 'forged_value']) {
    captured.push(await capture(page, scenario));
  }
  const file = 'artifacts/traces/web-traces.json';
  await mkdir('artifacts/traces', { recursive: true });
  await writeFile(file, JSON.stringify(captured, null, 2) + '\n');
  console.log('Captured browser exports:', file);
  const baseline = new URL('./baseline/web-traces.json', import.meta.url);
  if (existsSync(baseline)) {
    assert.deepEqual(captured, JSON.parse(await readFile(baseline, 'utf8')));
    console.log('All four paths match the baseline.');
  }
} finally {
  await browser?.close();
  await app.close();
}
