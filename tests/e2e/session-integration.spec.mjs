import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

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
