import assert from 'node:assert/strict';
import { listenHttps } from '../../server/loopback-https.mjs';
import { withFirefox } from './firefox.mjs';
import { harness } from './harness.mjs';
import { createLauncher } from './isolation.mjs';
import { labCerts, origin, serve } from './serve.mjs';

const { startRust, log, until } = harness('B07');
const events = [];
const evidence = {};
const launcher = createLauncher({ evidence, onEvent(event) {
  events.push(event);
  log('launcher', event);
} });
const errors = [];
const observed = (run, name) => events.some(e => e.run_id === run.run_id && e.observation === name);

async function open(browser, url) {
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.name));
  page.on('websocket', () => errors.push('WS fallback'));
  const response = await page.goto(url + '/frames');
  assert.equal(response.status(), 200);
  const csp = response.headers()['content-security-policy'].split('; ').find(s => s.startsWith('connect-src'));
  return { page, csp };
}

async function verify(page, rejected = false) {
  await page.getByRole('button').click();
  await page.waitForFunction(() => ['ok', 'error'].includes(document.querySelector('#status').dataset.state)
    && !document.querySelector('button').disabled, undefined, { timeout: 14000 });
  const status = page.getByRole('status');
  assert.equal(await status.getAttribute('data-state'), rejected ? 'error' : 'ok', await status.textContent());
  assert.deepEqual(await page.locator('tbody tr').allTextContents(), rejected ? []
    : ['1HelloHelloAck', '2JoinRoomUNKNOWN_FIELD', '3JoinRoomSERVER_BUSY']);
}

async function wrongOrigin(browser, run) {
  // Permit the target in this separate test page's CSP to test the Rust check independently.
  const other = await listenHttps((_, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<main></main>'),
    { port: 0, dir: labCerts, sources: new URL(run.endpoint).origin });
  const page = await browser.newPage();
  try {
    await page.goto('https://localhost:' + other.port);
    const result = await page.evaluate(async endpoint => {
      const wt = new WebTransport(endpoint, { allowPooling: false, requireUnreliable: true });
      wt.closed.catch(() => {});
      try {
        return await Promise.race([wt.ready.then(() => 'ready', e => e.name),
          new Promise(resolve => setTimeout(() => resolve('timeout'), 6000))]);
      } finally { wt.close(); }
    }, run.endpoint);
    assert.equal(result, 'WebTransportError');
    await until(() => events.some(e => e.run_id === run.run_id && e.observation === 'rejected'
      && e.field === 'origin'), 'foreign origin rejection');
    log('evidence', { run_id: run.run_id, foreignOrigin: other.port, rejectedBy: 'origin' });
  } finally {
    await page.close();
    await other.close();
  }
}

async function check(browser) {
  evidence.firefox = browser.version();
  const baseline = await startRust('trusted', undefined, { frames: true });
  try {
    const { page: ordinary } = await open(browser, origin);
    await verify(ordinary);
    const runs = [];
    for (const scenario of ['duplicate_request', 'cert_untrusted', 'cert_hostname', 'forged_value', 'normal']) {
      const run = await launcher.start(scenario);
      if (runs.length) assert.ok((await runs.at(-1).closed).expected);
      runs.push(run);
      assert.notEqual(run.pid, baseline.pid);
      assert.notEqual(run.tcpPort, 3000);
      assert.notEqual(run.udpPort, 4433);
      const { page, csp } = await open(browser, run.origin);
      assert.equal(csp, "connect-src 'self' " + new URL(run.endpoint).origin);
      assert.equal(await page.locator('#endpoint').textContent(), 'WebTransport · ' + run.endpoint);
      assert.equal(await page.locator('#experiment').textContent(), scenario + ' · ' + run.run_id);
      assert.equal(await page.evaluate(async () => (await fetch('/transport/endpoint.mjs?port=4433')).status), 404);
      const rejected = scenario.startsWith('cert_');
      await verify(page, rejected);
      if (rejected) {
        await until(() => observed(run, 'error'), 'handshake error');
        assert.ok(observed(run, 'server_hello') && !observed(run, 'accepted') && !observed(run, 'stream'));
      } else {
        await until(() => observed(run, 'handled'), 'valid JoinRoom handoff');
        if (scenario === 'duplicate_request') await wrongOrigin(browser, run);
        if (scenario === 'forged_value') {
          const mismatch = await page.evaluate(async stale => {
            const { selectTransport } = await import('/transport/index.mjs');
            const { createSession } = await import('/transport/session.mjs');
            const session = createSession(selectTransport().openTransport, {
              onActivity() {}, onClose() {}, onError() {}, onMessage() {},
            });
            try {
              await session.connect();
              const reply = await session.request(session.command('JoinRoom', null, {
                mode: 'create', target_room_id: null, display_name: '旅人', experiment_run_id: stale,
              }));
              return reply.payload.code;
            } finally { session.disconnect(); }
          }, runs[0].run_id);
          assert.equal(mismatch, 'EXPERIMENT_MISMATCH');
          log('evidence', { run_id: run.run_id, staleRun: runs[0].run_id, result: mismatch });
        }
      }
      log('evidence', { run_id: run.run_id, scenario, csp, rejected, ordinaryPid: baseline.pid,
        replies: await page.locator('tbody tr').count() });
      await page.close();
      await verify(ordinary);
    }
    await launcher.stop();
    assert.equal(new Set(runs.map(r => r.run_id)).size, runs.length);
    for (const run of runs) {
      const result = await run.closed;
      assert.ok(result.expected);
      assert.equal(result.evidence.coverage, 'complete', JSON.stringify(result.evidence.gaps));
    }
    await verify(ordinary);
    assert.equal(baseline.lines.filter(l => l.startsWith('event=handled ')).length, runs.length + 2);
    assert.deepEqual(errors, []);
    await ordinary.close();
  } finally {
    await Promise.all([launcher.stop(), baseline.stop()]);
  }
}

const close = await serve({ lab: true });
try { await withFirefox(check, { dir: labCerts }); }
finally { await close(); }
log('evidence', { result: 'passed', scenarios: 5, ordinarySessions: 7 });
