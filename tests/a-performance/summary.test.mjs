// All timestamps and verdicts in these self-tests are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headers, percentile, summarize } from './summary.mjs';

const files = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]]));
for (let round = 1; round <= 5; round++) {
  for (let i = 1; i <= 1100; i++) {
    const warm = i <= 100;
    const duration = warm ? 900000 : round * 1000 + i - 100;
    files.play_latency.push(['test', round, i, warm, 'p'+i, 'applied', i, duration].join(','));
  }
  for (let i = 1; i <= 100; i++) {
    files.certificate_latency.push(['test', round, i, 'cert_untrusted', 'cert_untrusted', i, i].join(','));
  }
  for (let i = 1; i <= 1000; i++) {
    files.dedup.push(['test', round, i, 'q'+i, 'unique', 'applied', '', i, i+1, false].join(','));
    files.dedup.push(['test', round, i, 'q'+i, 'duplicate', 'duplicate', 'applied', i+1, i+1, false].join(','));
  }
}
for (const k of Object.keys(files)) files[k] = files[k].join('\n') + '\n';

test('nearest-rank uses one-based positions and does not interpolate', () => {
  assert.equal(percentile([4, 1, 3, 2], 0.5), 2);
  assert.equal(percentile(Array.from({length: 20}, (_, i) => i+1), 0.95), 19);
  assert.throws(() => percentile([], 0.5));
});
test('five medians exclude warmups and use milliseconds', () => {
  const r = summarize(files);
  assert.ok(r.valid);
  assert.deepEqual(r.play, { p50_ms: 3.5, p95_ms: 3.95 });
  assert.deepEqual(r.certificate, { p50_ms: 0.05, p95_ms: 0.095 });
  assert.equal(r.dedup.pairs, 5000);
  assert.equal(r.dedup.blockedFraction, 1);
  assert.equal(r.dedup.falsePositiveFraction, 0);
});
test('missing samples, reused IDs, mixed runs and wrong warmups fail closed', () => {
  for (const change of [
    { play_latency: files.play_latency.split('\n').slice(0, -2).join('\n') },
    { play_latency: files.play_latency.replace(',p2,', ',p1,') },
    { play_latency: files.play_latency.replace(',true,', ',false,') },
    { dedup: files.dedup.replace('test,1,1,', 'other,1,1,') },
    { dedup: files.dedup.replace('q1,duplicate', 'q2,duplicate') },
  ]) assert.throws(() => summarize({ ...files, ...change }));
});
test('timeouts and other certificate cases are excluded by rejecting the run', () => {
  for (const failure of ['cert_untrusted,timeout', 'cert_hostname,cert_untrusted']) {
    const certificate_latency = files.certificate_latency.replace('cert_untrusted,cert_untrusted', failure);
    assert.throws(() => summarize({ ...files, certificate_latency }), /Certificate/);
  }
});
test('false positive, limit, timeout, conflict and extra change each reduce the numerator', () => {
  const dedup = files.dedup
    .replace('q1,unique,applied', 'q1,unique,duplicate')
    .replace('q2,duplicate,duplicate', 'q2,duplicate,RATE_LIMITED')
    .replace('q3,duplicate,duplicate', 'q3,duplicate,timeout')
    .replace('q4,duplicate,duplicate', 'q4,duplicate,COMMAND_ID_CONFLICT')
    .replace('q5,duplicate,duplicate,applied,6,6,false', 'q5,duplicate,duplicate,applied,6,6,true');
  const r = summarize({ ...files, dedup });
  assert.equal(r.valid, false);
  assert.equal(r.dedup.blocked, 4995);
  for (const k of ['falsePositive', 'otherRejections', 'incomplete', 'conflicts', 'changed']) {
    assert.equal(r.dedup[k], 1);
  }
});
