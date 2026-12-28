import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createApp } from '../../server/index.mjs';
import { checkRejectedUpgrade } from './socket-failure.mjs';

test('quick start during a pending Hello exports only the replacement handshake', async ({ page }) => {
  let connections = 0;
  const firstHello = Promise.withResolvers();
  await page.routeWebSocket('**/socket', socket => {
    if (++connections === 1) {
      // Hold the first handshake until the next quick start closes this socket.
      socket.onMessage(data => {
        if (JSON.parse(data).type === 'Hello') firstHello.resolve();
      });
    } else {
      socket.connectToServer();
    }
  });

  await page.goto('/');
  await page.click('#quick-start');
  await firstHello.promise;
  const previous = await page.locator('#connection-trace-id').innerText();
  await page.click('#quick-start');
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(page.locator('#connection-status')).toHaveText('连接就绪');
  await expect(page.locator('#connection-trace-id')).not.toHaveText(previous);
  expect(connections).toBe(2);

  const download = page.waitForEvent('download');
  await page.click('#export-events');
  const { connection } = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  expect(connection.status).toBe('ready');
  expect(connection.events.map(e => [e.trace_id, e.node, e.sequence])).toEqual([
    [connection.trace_id, 'connection_start', 0],
    [connection.trace_id, 'connection_ready', 1],
  ]);
  await expect(page.locator('#connection-trace-id')).toHaveText('CONN ' + connection.trace_id.slice(0, 8).toUpperCase());
});

test('a rejected WS upgrade reports a transport error and permits a clean retry', async ({ page }) => {
  const app = await createApp({ port: 0, lab: false });
  try {
    await page.goto(app.url);
    await checkRejectedUpgrade(page, app.server);
    await page.click('#quick-start');
    await expect(page.locator('#connection-status')).toHaveText('连接就绪');
    await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  } finally {
    await app.close();
  }
});

test('a normal close after open reports no handshake failure', async ({ page }) => {
  const app = await createApp({ port: 0, lab: false });
  try {
    await page.goto(app.url);
    const result = await page.evaluate(async () => {
      const { openWebSocket } = await import('/transport/websocket.mjs');
      const out = { opened: false, closed: 0, failures: 0 };
      let finish;
      const closed = new Promise(resolve => { finish = resolve; });
      const socket = openWebSocket({
        onText() {},
        onStatus(event) { if (event.state === 'failed') out.failures++; },
        onClose() { out.closed++; finish(); },
      });
      await socket.ready;
      out.opened = true;
      socket.close();
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))]);
      return out;
    });
    expect(result.opened).toBe(true);
    expect(result.closed).toBe(1);
    expect(result.failures).toBe(0);
  } finally {
    await app.close();
  }
});

test('a failed schema request is not reported as a socket failure', async ({ page }) => {
  await page.route('**/protocol/server-message.schema.json', route => route.fulfill({ status: 503 }));
  await page.goto('/');
  await page.click('#quick-start');
  await expect(page.locator('#notice-text')).toHaveText('无法加载接口合同');
  await expect(page.locator('#connection-status')).toHaveText('连接失败 · 原因未判定');
});
