// Browser preflight only. No game messages, callbacks, or outcomes are injected.
import { readFile } from 'node:fs/promises';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { createApp } from '../../server/index.mjs';
import { serveStatic } from '../../server/static.mjs';
import { certs, origin } from '../../server/loopback-https.mjs';
import { project } from './trace.mjs';

const mode = process.argv[2] ?? 'quic';
const wss = mode === 'wss';
const reference = mode === 'reference' || wss;
const report = { mode: wss ? 'wss-control' : reference ? 'ws-control' : 'quic', scope: 'page-preflight', trials: [] };

async function trial(browser, url, kind) {
  const context = await browser.newContext({ acceptDownloads: true });
  const row = { kind, step: 'navigate', webSockets: 0, health: 0, errors: 0, pages: [], ok: false };
  report.trials.push(row);
  // Register before navigating, including before the invitation popup's first request.
  context.on('request', r => { if (new URL(r.url()).pathname === '/api/health') row.health++; });
  context.on('page', p => {
    p.on('websocket', () => row.webSockets++);
    p.on('pageerror', () => row.errors++);
  });
  context.setDefaultTimeout(8000);
  const { expect } = await import('@playwright/test');
  const { playOne } = await import('../e2e/actions.mjs');
  const pages = [];
  async function observe() {
    row.pages = await Promise.all(pages.map(p => p.evaluate(() => ({
      ...window.__a13Counts,
      wssLabel: /本机 WSS/.test(document.querySelector('#transport-tag')?.textContent ?? ''),
      quicLabel: /QUIC/i.test(document.querySelector('#transport-tag')?.textContent ?? ''),
    }))));
  }
  try {
    await context.addInitScript(() => {
      const counts = window.__a13Counts = { ws: 0, game: 0, other: 0, ready: 0 };
      for (const key of ['WebTransport', 'WebSocket']) {
        const native = window[key];
        if (!native) continue;
        window[key] = new Proxy(native, {
          construct(target, args, ctor) {
            if (key === 'WebSocket') counts.ws++;
            else if (String(args[0]) === 'https://localhost:4433/game') counts.game++;
            else counts.other++;
            const t = Reflect.construct(target, args, ctor);
            if (key === 'WebTransport') t.ready.then(() => counts.ready++, () => {});
            return t;
          },
        });
      }
    });
    const host = await context.newPage();
    pages.push(host);
    if (!(await host.goto(url))?.ok()) return;
    row.step = 'entry';
    await observe();
    if (wss && !row.pages[0].wssLabel) return;
    if (!reference && (row.health || !row.pages[0].quicLabel)) return;
    row.step = 'join';
    if (kind === 'duo') {
      await host.click('#room-button');
      await host.fill('#player-name', '玩家甲');
      await host.click('#room-form button[type=submit]');
      await expect(host.locator('#phase-pill')).toHaveText('等待准备');
      const popup = host.waitForEvent('popup');
      await host.click('#invite-peer');
      const peer = await popup;
      pages.push(peer);
      await peer.click('#room-form button[type=submit]');
      await host.click('#ready-player');
      await peer.click('#ready-player');
      await host.click('#start-battle');
      await expect(peer.locator('#phase-pill')).toHaveText('玩家行动');
    } else await host.click('#quick-start');
    await expect(host.locator('#phase-pill')).toHaveText('玩家行动');
    row.step = 'play';
    if (!await playOne(host)) return;
    await expect(host.locator('#trace-status')).toHaveText('操作已确认');
    if (pages[1]) {
      for (const selector of ['#revision-label', '#enemy-hp-label']) {
        await expect(pages[1].locator(selector)).toHaveText(await host.locator(selector).innerText());
      }
    }
    row.step = 'trace';
    const pending = host.waitForEvent('download');
    await host.click('#export-events');
    const file = await pending;
    row.trace = project(JSON.parse(await readFile(await file.path(), 'utf8')));
    await file.delete();
    await observe();
    row.step = 'transport';
    const expected = wss ? 'wss' : reference ? 'ws_unencrypted' : 'webtransport_quic';
    if (row.errors || row.trace.sensitiveFindings || row.trace.transport !== expected || row.trace.scenario !== 'normal'
      || !row.trace.rows.some(t => t.status === 'applied')) return;
    row.ok = reference
      ? row.webSockets === pages.length && row.pages.every(p => p.ws === 1 && !p.game && !p.other && (!wss || p.wssLabel))
      : !row.health && !row.webSockets && row.pages.every(p =>
        p.quicLabel && p.game === 1 && p.ready === 1 && !p.ws && !p.other);
    if (row.ok) row.step = 'complete';
  } catch {
    // Browser exceptions can contain the join URL, local file paths or frame contents.
    await observe().catch(() => {});
  } finally {
    await context.close();
  }
}

try {
  if (!['quic', 'reference', 'wss'].includes(mode) || process.argv.length > 3) throw new Error();
  // Both documented TLS entries use localhost:3000. Keep the origin and trust
  // chain identical, varying only the server that supplies the page.
  const tlsConfig = wss ? {
    cert: await readFile(new URL('server.pem', certs)),
    key: await readFile(new URL('server-key.pem', certs)),
  } : null;
  const app = reference ? await createApp({ port: wss ? 3000 : 0, lab: false, tlsConfig }) : null;
  const close = reference ? () => app.close() : await serveStatic();
  try {
    await withFirefox(async browser => {
      for (const kind of ['duo', 'ai']) await trial(browser, wss ? origin : app?.url ?? origin, kind);
    }, { trust: wss || !reference });
  } finally {
    await close();
  }
  if (report.trials.length !== 2 || report.trials.some(t => !t.ok)) process.exitCode = 1;
  console.log(JSON.stringify(report));
} catch {
  console.error('Browser setup failed. Check mode, Firefox, test certificates and TCP 3000.');
  process.exitCode = 2;
}
