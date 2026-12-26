import { expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Use a test-owned server. Only the WebSocket upgrade fails, so the health
// check and both schemas still load normally, including over HTTPS.
export async function checkRejectedUpgrade(page, server) {
  const handlers = server.listeners('upgrade');
  const reject = (_req, socket) => {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  };
  for (const handler of handlers) server.off('upgrade', handler);
  server.on('upgrade', reject);
  try {
    await page.click('#quick-start');
    await expect(page.locator('#notice-text')).toHaveText('无法连接游戏服务，请确认服务仍在运行。局域网玩家请核对本次邀请。');
    await expect(page.locator('#connection-status')).toHaveText('连接失败 · 传输错误');
    const download = page.waitForEvent('download');
    await page.click('#export-events');
    const { connection, traces } = JSON.parse(await readFile(await (await download).path(), 'utf8'));
    expect(connection).toMatchObject({ status: 'failed', code: 'transport_error' });
    expect(connection.events.map(e => [e.node, e.outcome, e.code])).toEqual([
      ['connection_start', 'entered', null],
      ['connection_failed', 'rejected', 'transport_error'],
    ]);
    expect(traces).toEqual([]);
  } finally {
    server.off('upgrade', reject);
    for (const handler of handlers) server.on('upgrade', handler);
  }
}
