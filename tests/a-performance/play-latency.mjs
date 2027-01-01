// TC-M01 only. Never infer service latency from a Playwright or pipe timestamp.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { launchRoom } from '../../server/desktop/room.mjs';
import { prepareCertificates } from '../../server/security/quic-certs.mjs';
import { serveStatic } from '../../server/static.mjs';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { drive } from './dedup-browser.mjs';
import { timingReader } from './timing.mjs';
import { headers, percentile } from './summary.mjs';

const smoke = process.argv[2] === '--smoke';
assert.ok(process.argv.length === (smoke ? 3 : 2));
const run = 'a14-' + randomUUID().replaceAll('-', '').slice(0, 16);
const dir = join('artifacts', 'a-performance', run);
mkdirSync(dir, { recursive: true });
console.log(dir);
const count = smoke ? 24 : 1100;
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const save = (name, value) => writeFileSync(join(dir, name), value + '\n', { flag: 'wx' });
const report = { run, scope: smoke ? 'TC-M01 smoke' : 'TC-M01 independent', verified: false, rounds: [] };
const csv = [headers.play_latency];
const root = prepareCertificates(resolve('local-data/certs'), false);
const meta = { run, count, start: new Date().toISOString(),
  os: release(), memory: totalmem(), cpu: cpus()[0]?.model, node: process.version,
  base: execFileSync('git', ['rev-parse','HEAD'], { encoding: 'utf8' }).trim(),
  endpoint: 'game', protocol: 'QUIC', clients: 2, clock: 'server_monotonic_us', rules: 'coop-demo-v1',
  source: Object.fromEntries(['Cargo.lock','package-lock.json','target/release/sgl-room.exe',
    'tests/a-performance/play-latency.mjs','tests/a-performance/dedup-browser.mjs',
    'tests/a-performance/timing.mjs'].map(file => [file, hash(file)])),
  certificate: hash(join(root, 'server.pem')) };

async function collect(browser, round) {
  const input = timingReader();
  const receipts = [];
  const summary = { round, clean: false };
  report.rounds.push(summary);
  let fault;
  const room = launchRoom(undefined, { observeTiming(line) {
    try { input.observe(line); } catch (e) { fault ??= e; }
  } });
  try {
    await room.wait();
    if (fault) throw fault;
    // In smoke mode also exercise the uninstrumented Release build. Verify
    // actual gameplay before reporting the missing start and end points.
    if (!smoke && !input.enabled) throw new Error('S9_TIMING_UNAVAILABLE');
    const page = await browser.newPage();
    let sockets = 0;
    try {
      page.on('websocket', () => sockets++);
      await page.goto('https://localhost:3000/frames');
      await page.exposeFunction('recordPlay', (index, result) => {
        assert.ok(index === receipts.length + 1 && result === 'applied');
        receipts.push(result);
      });
      const result = await page.evaluate(drive, { round, count, playOnly: true });
      assert.ok(!result.failure && result.connections === 2 && !sockets && result.count === count
        && result.battles > 1 && receipts.length === count);
      summary.battles = result.battles;
    } finally { await page.close(); }
  } finally {
    summary.clean = await room.close();
    summary.receipts = receipts.length;
    summary.timestamps = input.received;
    summary.marker = input.enabled;
    // Retain observed rows even on a partial or rejected run, never raw pipe lines.
    save('round-' + round + '.json', JSON.stringify({ receipts, timings: input.records() }));
  }
  if (fault) throw fault;
  assert.ok(summary.clean);
  const { records, p50_ms, p95_ms } = input.finish(receipts, { smoke });
  if (smoke) return;
  Object.assign(summary, { p50_ms, p95_ms });
  for (const r of records) {
    csv.push([run, round, r.index, r.warmup, 'Q' + ((round - 1) * count + r.index),
      r.result, r.start_us, r.end_us - r.start_us].join(','));
  }
}

const stop = await serveStatic();
try {
  await withFirefox(async browser => {
    meta.browser = browser.version();
    save('meta.json', JSON.stringify(meta, null, 2));
    for (let i = 1; i <= (smoke ? 1 : 5); i++) await collect(browser, i);
  });
  if (!smoke) {
    save('play_latency.csv', csv.join('\n'));
    report.median_p50_ms = percentile(report.rounds.map(r => r.p50_ms), .5);
    report.median_p95_ms = percentile(report.rounds.map(r => r.p95_ms), .5);
  }
  report.verified = true;
} catch (err) {
  report.failure = /^S9_[A-Z_]+$/.test(err.message) ? err.message : 'S9_RUN_FAILED';
  process.exitCode = 1;
} finally {
  await stop();
  save('result.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
