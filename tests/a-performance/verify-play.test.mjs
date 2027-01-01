// Deterministic in-memory examples exercise the offline reader, not the benchmark.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headers } from './summary.mjs';
import { verifyPlay } from './verify-play.mjs';

function example() {
  const run = 'a14-0123456789abcdef';
  const meta = { run, count: 1100, endpoint: 'game', protocol: 'QUIC', clients: 2, clock: 'server_monotonic_us' };
  const report = { run, scope: 'TC-M01 independent', verified: true, rounds: [],
    median_p50_ms: .502, median_p95_ms: .952 };
  const rows = [headers.play_latency];
  const evidence = [3, 1, 4, 0, 2].map((offset, i) => {
    const round = i + 1, timings = [];
    for (let index = 1; index <= 1100; index++) {
      const start_us = index * 2000, elapsed = index <= 100 ? 1900 : index - 100 + offset;
      timings.push({ index, start_us, end_us: start_us + elapsed, result: 'applied' });
      rows.push([run, round, index, index <= 100, 'Q' + rows.length, 'applied', start_us, elapsed].join(','));
    }
    report.rounds.push({ round, battles: 100, clean: true, marker: true, receipts: 1100,
      timestamps: 1100, p50_ms: (500 + offset) / 1000, p95_ms: (950 + offset) / 1000 });
    return { receipts: Array(1100).fill('applied'), timings };
  });
  return { meta, report, evidence, csv: rows.join('\n') };
}

test('recompute per-round ranks and medians without mixing in warmups', () => {
  const { meta, report, evidence, csv } = example();
  const result = verifyPlay(meta, report, evidence, csv);
  assert.equal(result.count, 5000);
  assert.equal(result.warmups, 500);
  assert.equal(result.median_p95_ms, .952);
  assert.equal(result.median_p50_ms, .502);
  assert.equal(result.battles, 500);
});

test('refuse partial evidence, mismatched clocks, stale results and edited CSV', () => {
  const { meta, report, evidence, csv } = example();
  const verify = () => verifyPlay(meta, report, evidence, csv);
  assert.throws(() => verifyPlay(meta, report, evidence, csv.replace('Q1,', 'Q2,')), /CSV/);
  assert.throws(() => verifyPlay(meta, report, evidence.slice(1), csv), /five/);
  report.median_p50_ms = 1;
  assert.throws(verify, /median/);
  report.rounds[0].p95_ms = 0;
  assert.throws(verify, /percentile/);
  evidence[0].timings[1].start_us = 0;
  assert.throws(verify, /clock/);
  evidence[0].receipts[0] = 'rejected';
  assert.throws(verify, /receipt/);
  report.rounds[0].marker = false;
  assert.throws(verify, /Incomplete/);
  report.scope = 'TC-M01 smoke';
  assert.throws(verify, /Wrong run/);
});
