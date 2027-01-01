// Offline cross-check of one TC-M01 run. Never generate or repair a missing observation.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { headers } from './summary.mjs';

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function verifyPlay(meta, report, evidence, csv) {
  check(/^a14-[0-9a-f]{16}$/.test(meta.run) && report.run === meta.run
    && report.scope === 'TC-M01 independent' && report.verified === true && !report.failure
    && meta.endpoint === 'game' && meta.protocol === 'QUIC' && meta.clients === 2
    && meta.clock === 'server_monotonic_us' && meta.count === 1100, 'Wrong run, clock or transport');
  const rows = csv.trimEnd().split(/\r?\n/);
  check(rows.shift() === headers.play_latency && rows.length === 5500
    && report.rounds.length === 5 && evidence.length === 5, 'Expected five complete rounds');
  const rounds = evidence.map(({ receipts, timings }, i) => {
    const group = report.rounds[i], round = i + 1;
    check(group.round === round && group.clean === true && group.marker === true
      && group.receipts === 1100 && group.timestamps === 1100
      && Number.isSafeInteger(group.battles) && group.battles > 1
      && receipts.length === 1100 && timings.length === 1100, 'Incomplete round ' + round);
    const durations = [];
    let last = 0;
    for (const [j, sample] of timings.entries()) {
      const { index, start_us, end_us, result } = sample;
      const offset = i * 1100 + j;
      check(Object.keys(sample).length === 4 && index === j + 1
        && result === 'applied' && receipts[j] === result, 'Bad receipt or sample ' + (offset + 1));
      check(Number.isSafeInteger(start_us) && Number.isSafeInteger(end_us)
        && start_us >= last && end_us >= start_us, 'Invalid clock ' + (offset + 1));
      last = end_us;
      const elapsed = end_us - start_us;
      check(rows[offset] === [meta.run, round, index, j < 100, 'Q' + (offset + 1), result,
        start_us, elapsed].join(','), 'CSV differs from evidence at sample ' + (offset + 1));
      if (j >= 100) durations.push(elapsed);
    }
    durations.sort((a, b) => a - b);
    // Nearest ranks 500 and 950 in exactly 1,000 observations, in milliseconds.
    const p50_ms = durations[499] / 1000, p95_ms = durations[949] / 1000;
    check(p50_ms === group.p50_ms && p95_ms === group.p95_ms, 'Incorrect percentile in round ' + round);
    return { round, battles: group.battles, warmups: 100, count: durations.length, p50_ms, p95_ms };
  });
  const median = field => rounds.map(r => r[field]).sort((a, b) => a - b)[2];
  check(median('p50_ms') === report.median_p50_ms && median('p95_ms') === report.median_p95_ms,
    'Incorrect median of round percentiles');
  return { run: meta.run, verified: true, rounds, count: 5000, warmups: 500,
    battles: rounds.reduce((n, r) => n + r.battles, 0),
    median_p50_ms: median('p50_ms'), median_p95_ms: median('p95_ms'),
    csvHash: createHash('sha256').update(csv).digest('hex') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  check(process.argv.length === 3, 'Usage: node tests/a-performance/verify-play.mjs <run-directory>');
  const read = name => readFileSync(join(process.argv[2], name), 'utf8');
  const json = name => JSON.parse(read(name));
  const evidence = Array.from({ length: 5 }, (_, i) => json('round-' + (i + 1) + '.json'));
  console.log(JSON.stringify(verifyPlay(json('meta.json'), json('result.json'),
    evidence, read('play_latency.csv')), null, 2));
}
