// Separate TC-M02 rehearsal. Never append this file to an official S9 run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { launchRoom } from '../../server/desktop/room.mjs';
import { prepareCertificates } from '../../server/security/quic-certs.mjs';
import { percentile } from './summary.mjs';

const home = resolve('artifacts/a-performance');
mkdirSync(home, { recursive: true });
const dir = mkdtempSync(join(home, 'cert-only-'));
console.log(dir);
const lab = prepareCertificates(resolve('local-data/certs'), true);
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const binary = resolve('target/release/a-cert-measure.exe');
const locks = readFileSync('Cargo.lock', 'utf8');
for (const name of ['Cargo.toml', 'certificate.rs']) {
  copyFileSync(resolve('tests/a-performance/native', name), join(dir, name));
}
copyFileSync('Cargo.lock', join(dir, 'Cargo.lock'));
const cargo = args => execFileSync('cargo', args, { cwd: dir, windowsHide: true, stdio: 'inherit' });
cargo(['build', '--offline', '--release', '--target-dir', resolve('target')]);
for (const match of readFileSync(join(dir, 'Cargo.lock'), 'utf8').matchAll(/^checksum = "[a-f0-9]{64}"$/gm)) {
  assert.ok(locks.includes(match[0]), 'probe dependency outside the repository lock');
}
const meta = {
  scope: 'TC-M02 independent rehearsal', client: 'native', recovery: false,
  server: hash('target/release/sgl-room.exe'), probe: hash(binary), lock: hash('Cargo.lock'),
  ca: hash(join(lab, 'trusted/ca.pem')), leaf: hash(join(lab, 'untrusted/server.pem')),
};
writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2), { flag: 'wx' });

async function run(fixture, mode) {
  const room = launchRoom(fixture);
  const rows = [];
  try {
    await room.wait();
    const child = spawn(binary, [mode], { windowsHide: true, stdio: ['ignore','pipe','ignore'] });
    const done = new Promise(resolve => {
      child.once('error', () => resolve(-1));
      child.once('close', resolve);
    });
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        const match = /^(\d+) (\d+) (connected|cert_untrusted|cert_hostname|timeout|other) (\d+) (\d+)$/.exec(line);
        assert.ok(match);
        const [, round, index, error, start, end] = match;
        const row = { round: +round, index: +index, error, start_us: +start, end_us: +end };
        appendFileSync(join(dir, fixture + '-' + mode + '.jsonl'), JSON.stringify(row) + '\n');
        assert.equal(row.round, Math.floor(rows.length / 100) + 1);
        assert.equal(row.index, rows.length % 100 + 1);
        assert.ok(row.end_us >= row.start_us && row.start_us >= (rows.at(-1)?.end_us ?? 0));
        rows.push(row);
      }
      assert.equal(await done, 0);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await done;
    }
  } finally { assert.ok(await room.close(), 'unclean release shutdown'); }
  assert.equal(rows.length, mode === 'sample' ? 500 : 1);
  return rows;
}

assert.equal((await run('trusted', 'control'))[0].error, 'connected');
assert.equal((await run('untrusted', 'control'))[0].error, 'cert_untrusted');
const rows = await run('untrusted', 'sample');
const rounds = Array.from({length: 5}, (_, i) => {
  const group = rows.filter(r => r.round === i + 1);
  const times = group.filter(r => r.error === 'cert_untrusted').map(r => r.end_us - r.start_us);
  return { round: i + 1, confirmed: times.length, missing: group.length - times.length,
    p50_ms: times.length === 100 ? percentile(times, 0.50) / 1000 : null,
    p95_ms: times.length === 100 ? percentile(times, 0.95) / 1000 : null };
});
const valid = rounds.every(r => !r.missing);
const median = name => valid ? percentile(rounds.map(r => r[name]), 0.50) : null;
const result = { valid, rounds, median_p50_ms: median('p50_ms'), median_p95_ms: median('p95_ms') };
writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
console.log(JSON.stringify(result));
if (!valid) process.exitCode = 1;
