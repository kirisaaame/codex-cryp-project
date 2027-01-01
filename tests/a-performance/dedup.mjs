// Independent TC-M03/M04 run. Never combine a partial run with a different S9 schedule.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { launchRoom } from '../../server/desktop/room.mjs';
import { prepareCertificates } from '../../server/security/quic-certs.mjs';
import { serveStatic } from '../../server/static.mjs';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { drive } from './dedup-browser.mjs';
import { headers } from './summary.mjs';

const quick = process.argv[2] === '--smoke';
assert.ok(process.argv.length === (quick ? 3 : 2));
const count = quick ? 24 : 1000, total = quick ? 1 : 5;
const run = 'a14-' + randomUUID().replaceAll('-', '').slice(0, 16);
const dir = join('artifacts', 'a-performance', run);
mkdirSync(dir, { recursive: true });
console.log(dir);
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const json = (file, obj) => writeFileSync(join(dir, file), JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
const cert = prepareCertificates(resolve('local-data/certs'), false);
const rounds = [];
const meta = { run, scope: quick ? 'smoke' : 'TC-M03/M04 independent', count, total,
  start: new Date().toISOString(), protocol: 'QUIC', endpoint: 'game', rules: 'coop-demo-v1',
  client: 'Firefox headless x 2 sessions', mode: 'normal battles, one attack per player per turn',
  minSpacingMs: 55, os: release(), cpu: cpus()[0]?.model, memory: totalmem(), node: process.version,
  base: execFileSync('git', ['rev-parse','HEAD'], { encoding: 'utf8' }).trim(),
  source: Object.fromEntries(['Cargo.lock','package-lock.json','target/release/sgl-room.exe',
    'tests/a-performance/dedup.mjs','tests/a-performance/dedup-browser.mjs'].map(file => [file, hash(file)])),
  certificate: hash(join(cert, 'server.pem')) };
const csv = join(dir, 'dedup.csv');
writeFileSync(csv, headers.dedup + '\n', { flag: 'wx' });
const stop = await serveStatic();
let room, closed = false, finished = false;
try {
  room = launchRoom();
  await room.wait();
  await withFirefox(async browser => {
    meta.browser = browser.version();
    json('meta.json', meta);
    for (let round = 1; round <= total; round++) {
      let seen = 0, previous = 0, websockets = 0;
      const page = await browser.newPage();
      try {
        page.on('websocket', () => websockets++);
        await page.goto('https://localhost:3000/frames');
        await page.exposeFunction('recordPair', observation => {
          const { index, seat, battle, before, after, repeat, result, repeated, original, commits, extra, alias } = observation;
          assert.ok([index, seat, battle, before, after, repeat, commits, extra, alias].every(Number.isSafeInteger));
          assert.ok(index === seen + 1 && alias === (round - 1) * count + index && [1,2].includes(seat)
            && battle > 0 && before >= previous && after === before + 1 && repeat === after
            && result === 'applied' && repeated === 'duplicate' && original === result && commits === 1 && extra === 0);
          const key = [run, round, index, 'Q' + alias];
          const details = { round, index, session: (round - 1) * 2 + seat, battle, intent: alias,
            before, after, repeat, result, repeated, original, commits, extra };
          appendFileSync(join(dir, 'pairs.jsonl'), JSON.stringify(details) + '\n');
          appendFileSync(csv, [[...key,'unique',result,'',before,after,false],
            [...key,'duplicate',repeated,original,after,repeat,false]].map(row => row.join(',')).join('\n') + '\n');
          previous = repeat;
          seen++;
          if (seen % 100 === 0) console.log(round, seen);
        });
        const result = await page.evaluate(drive, { round, count });
        rounds.push(result);
        console.log(JSON.stringify(result));
        assert.ok(!result.failure && websockets === 0 && seen === count && result.connections === 2
          && result.battles > 1 && result.revision === previous);
      } finally { await page.close(); }
    }
    finished = true;
  });
} catch {
  process.exitCode = 1;
  console.error('Incomplete run. Keep all rows for diagnosis.');
} finally {
  try { if (room) closed = await room.close(); }
  finally { await stop(); }
  const valid = closed && finished;
  json('result.json', { valid, closed, rounds, csvHash: hash(csv) });
  if (!valid) process.exitCode = 1;
}
