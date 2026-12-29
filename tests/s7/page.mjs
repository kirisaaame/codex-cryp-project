import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { expect } from '@playwright/test';
import { labCerts } from '../../prototypes/quic-echo/serve.mjs';
import { playOne } from '../e2e/actions.mjs';
import { capture, observe, view } from '../s6/page-observer.mjs';
import { paired, plays, session, shutdown } from '../s6/page-check.mjs';
import { indexTransport } from '../s6/correlate.mjs';
import { check, verifyFailure, wireFor } from './check.mjs';
import { roomShutdown } from '../room-shutdown.mjs';

const ca = fileURLToPath(new URL('ca.pem', labCerts));
const hash = file => new X509Certificate(readFileSync(file)).fingerprint256.replaceAll(':', '').toLowerCase();
export const trustRoot = hash(ca);

function diagnose(fixture) {
  const file = fileURLToPath(new URL('../' + fixture + '/server.pem', labCerts));
  const result = spawnSync(process.env.OPENSSL_PATH || 'openssl', [
    'verify', '-CAfile', ca, '-no-CApath', '-no-CAstore', '-purpose', 'sslserver', '-verify_hostname', 'localhost', file,
  ], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
  if (result.error) throw result.error;
  const hits = [...result.stderr.matchAll(/error (\d+) at (\d+) depth/g)];
  const code = result.status === 0 ? 0 : result.status === 2 && hits.length === 1 &&
    hits[0][2] === '0' ? Number(hits[0][1]) : null;
  check(hash(ca) === trustRoot, 'trust changed');
  return { fingerprint: hash(file), code };
}

async function open(browser, run) {
  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(11000);
  const counts = await observe(ctx, '.', run.alias, run.origin);
  const host = await ctx.newPage();
  await host.goto(run.origin);
  await expect(host.locator('#transport-tag')).toContainText('QUIC');
  const badge = host.locator('#experiment-badge');
  if (run.scenario === 'normal') await expect(badge).toHaveText('独立对照 · 普通房间');
  if (run.scenario?.startsWith('cert_')) {
    const name = run.scenario === 'cert_untrusted' ? '证书不受信任' : '主机名不符';
    await expect(badge).toHaveText('独立证书实验 · ' + name);
    await expect(host.locator('#experiment-strip')).toContainText('不判定具体证书原因');
    await expect(host.locator('#run-certificate')).toHaveCount(0);
  }
  return { ctx, counts, host };
}

async function submit(page) {
  await page.fill('#player-name', '联调');
  await page.click('#room-form button[type=submit]');
}

async function attempt(host) {
  const start = performance.now();
  await host.click('#room-button');
  await submit(host);
  await host.waitForFunction(() => window.b16.sessions.at(-1)?.rows.some(r => r.event === 'failed'));
  const elapsed_ms = Math.ceil(performance.now() - start);
  const rows = await host.evaluate(() => window.b16.sessions.at(-1).rows);
  check(rows.every(r => !['sent', 'ready', 'decoded'].includes(r.event)) && !(await view(host)).connected,
    'failed attempt sent data');
  const failed = rows.filter(r => r.event === 'failed');
  check(failed.length === 1, 'failed status');
  return { outcome: rows.find(r => r.event === 'failure_kind')?.data, elapsed_ms };
}

export async function certificate(browser, run, lines, stop, inspect) {
  const { ctx, host, counts } = await open(browser, run);
  try {
    const diagnostic = diagnose(run.fixture);
    const result = await attempt(host);
    if (run.scenario.startsWith('cert_')) {
      await expect(host.locator('#connection-summary')).toContainText('尚未判定证书');
    }
    await expect.poll(() => lines.includes('session=1 event=closed')).toBe(true);
    await inspect?.(host, run);
    await stop();
    check(!Object.values(counts).some(Boolean), 'fallback');
    return { ...verifyFailure(run, lines, result.outcome, diagnostic), elapsed_ms: result.elapsed_ms };
  } finally { await ctx.close(); }
}

export async function offline(browser, run, stop) {
  const { ctx, host } = await open(browser, run);
  try {
    // Load the session module while HTTPS is live. Start only after UDP release.
    await host.evaluate(() => import('/transport/webtransport.mjs').then(() => true));
    await stop();
    const start = performance.now();
    const outcome = await host.evaluate(async () => {
      const { openWebTransport } = await import('/transport/webtransport.mjs');
      const channel = openWebTransport({ onText() {}, onClose() {} });
      try { await channel.ready; return 'ready'; }
      catch { return window.b16.sessions.at(-1).rows.find(r => r.event === 'failure_kind')?.data; }
      finally { channel.close(); }
    });
    check(['WebTransportError', 'timeout'].includes(outcome), 'offline');
    return { stage: 'unreachable', outcome, elapsed_ms: Math.ceil(performance.now() - start) };
  } finally { await ctx.close(); }
}

export async function game(browser, run, inspect) {
  const { ctx, host, counts } = await open(browser, run);
  const standard = run.origin === 'https://localhost:3000' && run.udpPort === 4433;
  if (!standard) {
    const diagnostic = diagnose('trusted');
    check(diagnostic.code === 0 && diagnostic.fingerprint === run.fingerprint, 'trusted leaf');
  }
  const started = performance.now();
  await host.click('#room-button');
  await submit(host);
  await expect(host.locator('#phase-pill')).toHaveText('等待准备');
  const join_ms = Math.ceil(performance.now() - started);
  const popup = ctx.waitForEvent('page');
  await host.click('#invite-peer');
  const peer = await popup;
  await submit(peer);
  const pages = [host, peer];
  for (const p of pages) await p.click('#ready-player');
  await host.click('#start-battle');
  async function synchronized(revision) {
    for (const p of pages) {
      await expect.poll(async () => {
        const state = await view(p);
        return state.connected && !state.busy && state.snapshot?.revision === revision;
      }).toBe(true);
    }
    const pair = await Promise.all(pages.map(async p => (await view(p)).snapshot));
    paired(pair, revision);
    return pair;
  }
  const views = [await synchronized(5)];
  async function finish(lines, stop) {
    try {
      check(equal(views[0], await synchronized(5)), 'control changed');
      check(await playOne(host), 'play');
      views.push(await synchronized(6));
      await host.waitForFunction(() => window.b16.sessions.at(-1).rows.some(r => r.event === 'animation'));
      await inspect?.(host, run);
      const stopped = await stop();
      for (const p of pages) await expect(p.locator('#phase-pill')).toHaveText('连接已断开');
      const clients = await Promise.all(pages.map(capture));
      if (standard) lines = stopped.lines;
      const wire = standard ? indexTransport(lines, stopped.pid, run.alias) : wireFor(run, lines);
      check(wire.id === run.instance && wire.port === run.udpPort, 'control instance');
      check(wire.connections.length === 2 && !Object.values(counts).some(Boolean), 'duel');
      const resources = roomShutdown(lines, { initial: 0, rooms: 1, connections: 2, cache: 4 });
      const tables = clients.map((c, i) => session(c, wire, 'C' + (i + 1)));
      const result = plays({ clients, views, first: { lines } }, wire, tables, 1);
      const notices = await Promise.all(pages.map(async (p, i) =>
        shutdown(clients[i], views[1][i], await view(p), tables[i])));
      return { join_ms, counts, tables, result, notices, resources };
    } finally { await ctx.close(); }
  }
  return { finish };
}
