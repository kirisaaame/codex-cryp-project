import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { X509Certificate, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { withFirefox } from './firefox.mjs';
import { certs, origin, serve } from './serve.mjs';
import { endpoint } from './public/probe.mjs';

const run = join('artifacts', 'quic', 'S01-' + randomUUID());
mkdirSync(run, { recursive: true });
console.log(run);
function log(source, data) {
  const record = { at: new Date().toISOString(), ...data };
  console.log(source, JSON.stringify(record));
  appendFileSync(join(run, source + '.jsonl'), JSON.stringify(record) + '\n');
}

async function until(condition, label, ms = 6000) {
  const end = performance.now() + ms;
  while (!condition()) {
    if (performance.now() >= end) throw new Error('Timed out: ' + label);
    await delay(30);
  }
}

async function startRust() {
  const binary = process.platform === 'win32' ? 'quic-echo.exe' : 'quic-echo';
  const child = spawn(resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug', binary),
    ['--stop-on-stdin'], { windowsHide: true });
  const lines = [];
  let error, exited = false;
  child.on('error', e => { error = e; });
  child.once('close', () => { exited = true; });
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', line => {
      log('rust', { pid: child.pid, line });
      lines.push(line);
    });
  }
  async function stop() {
    if (!exited) child.stdin.end();
    try {
      await until(() => exited, 'Rust shutdown', 4000);
      assert.equal(child.exitCode, 0);
      assert.ok(lines.includes('event=stopped'));
    } finally {
      if (!exited) child.kill();
    }
  }
  try {
    await until(() => exited || lines.some(l => l === 'event=ready url=' + endpoint), 'Rust startup');
    if (error) throw error;
    assert.ok(!exited, 'Rust exited on startup. Check port 4433 and certificates.');
  } catch (e) {
    if (!exited) child.kill();
    throw e;
  }
  return { lines, stop };
}

async function send(page, server, id, expected = 'ok') {
  await page.getByLabel('探测编号').fill(String(id));
  await page.getByRole('button', { name: '发送探测' }).click();
  const row = page.locator('tbody tr').first();
  await row.locator('td').first().waitFor();
  await page.waitForSelector('tbody tr:first-child[data-state]', { timeout: 7500 });
  const [sent, received, ms, result] = await row.locator('td').allTextContents();
  log('browser', { sent, received, ms, result, status: await page.locator('#status').textContent() });
  assert.equal(sent, String(id));
  assert.equal(await row.getAttribute('data-state'), expected);
  assert.equal(received, expected === 'ok' ? sent : '—');
  if (expected === 'ok') {
    await until(() => server.lines.some(l => l.endsWith(' event=received id=' + id)), 'Rust receive record');
    const rx = server.lines.find(l => l.endsWith(' event=received id=' + id));
    const session = rx.split(' ')[0];
    assert.ok(server.lines.some(l => l.startsWith(session + ' event=accepted alpn=h3 ')));
    await until(() => server.lines.includes(session + ' event=closed'), 'session cleanup');
    assert.ok(server.lines.includes(session + ' event=sent id=' + id));
    assert.ok(!server.lines.some(l => l.startsWith(session + ' event=error') || l === session + ' event=timeout'));
    return session;
  }
}

// Hold a real stream-less session open to make interruption deterministic.
async function hold(page, server) {
  const start = server.lines.length;
  await page.evaluate(async url => {
    window.held = new WebTransport(url, { allowPooling: false, requireUnreliable: true });
    window.ended = window.held.closed.then(() => 'closed', () => 'failed');
    await Promise.race([window.held.ready, new Promise((_, reject) => {
      setTimeout(() => reject(new Error('session timeout')), 5000);
    })]);
  }, endpoint);
  await until(() => server.lines.slice(start).some(l => l.includes('event=accepted')), 'open session');
  return server.lines.slice(start).find(l => l.includes('event=accepted')).split(' ')[0];
}

const close = await serve();
try {
  const fingerprint = name => new X509Certificate(readFileSync(new URL(name, certs))).fingerprint256;
  log('browser', { origin, endpoint, ca: fingerprint('ca.pem'), server: fingerprint('server.pem') });
  await withFirefox(async browser => {
    const page = await browser.newPage();
    await assert.rejects(page.goto(origin), /SEC_ERROR_UNKNOWN_ISSUER/);
    log('browser', { control: 'HTTPS without development CA', result: 'SEC_ERROR_UNKNOWN_ISSUER' });
  }, { trust: false });

  await withFirefox(async browser => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('websocket', () => errors.push('unexpected WebSocket'));
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (['warning', 'error'].includes(m.type())) errors.push(m.text()); });
    await page.goto(origin);
    assert.equal(page.url(), origin + '/');
    assert.equal(await page.title(), 'QUIC 往返测试 · SecureGameLink');
    assert.equal(await page.locator('h1').innerText(), 'QUIC 往返测试');
    assert.equal(await page.evaluate(async () => (await fetch('/server-key.pem')).status), 404);
    log('browser', { firefox: browser.version(), node: process.version, platform: process.platform });
    let server = await startRust();
    try {
      const first = await send(page, server, 1001);
      assert.notEqual(await send(page, server, 1002), first);
      await page.screenshot({ path: join(run, 'desktop.png') });
      const held = await hold(page, server);
      await page.reload();
      await until(() => server.lines.includes(held + ' event=closed'), 'reload cleanup');
      assert.equal(await page.locator('tbody tr').count(), 0);
      log('browser', { reload: 'closed', session: held, timeout: server.lines.includes(held + ' event=timeout') });
      await page.setViewportSize({ width: 390, height: 844 });
      await send(page, server, 4294967295);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: join(run, 'mobile.png') });
      await hold(page, server);
      await server.stop();
      const ended = await page.evaluate(() => Promise.race([window.ended,
        new Promise(resolve => setTimeout(() => resolve('timeout'), 5000))]));
      assert.notEqual(ended, 'timeout');
      log('browser', { interrupted: ended });
      await send(page, null, 2001, 'error');
      await page.screenshot({ path: join(run, 'offline.png') });
      server = await startRust();
      await send(page, server, 2002);
      assert.deepEqual(errors, []);
    } finally {
      await server.stop();
    }
  });
} finally {
  await close();
}
const closeAgain = await serve();
await closeAgain();
log('browser', { result: 'passed', rebound: ['tcp/3000', 'udp/4433'] });
