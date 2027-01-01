// TC-M01 accepts server-side timing records only. No timestamps are derived
// from pipe arrival, the browser, the receipt, or existing human-readable logs.
import { percentile } from './summary.mjs';

const marker = 'event=s9_timing version=1';
const timing = /^event=s9_play seq=([1-9]\d{0,3}) start_us=(0|[1-9]\d{0,15}) end_us=(0|[1-9]\d{0,15}) result=(applied|noop|rejected|duplicate)$/;

export function timingReader() {
  const samples = [];
  let enabled = false, fault;
  function fail(code) {
    fault ??= new Error(code);
    throw fault;
  }
  return {
    get enabled() { return enabled; },
    get received() { return samples.length; },
    records() { return samples.map(row => ({ ...row })); },
    observe(line) {
      if (fault) throw fault;
      if (!line.startsWith('event=s9_')) return;
      if (!enabled && line === marker) { enabled = true; return; }
      const match = timing.exec(line);
      if (!enabled || !match) fail('S9_INVALID_RECORD');
      const [, n, start, end, result] = match;
      const start_us = Number(start), end_us = Number(end);
      if (+n !== samples.length + 1 || +n > 1100) fail('S9_SEQUENCE');
      if (!Number.isSafeInteger(start_us) || !Number.isSafeInteger(end_us)
          || end_us < start_us || start_us < (samples.at(-1)?.end_us ?? 0)) fail('S9_CLOCK');
      samples.push({ index: +n, start_us, end_us, result });
    },
    // Each process handles one serial round. The client counts unique
    // PlayCard receipts only. Control requests do not advance the sequence.
    finish(receipts, { smoke = false } = {}) {
      if (fault) throw fault;
      if (!enabled) fail('S9_TIMING_UNAVAILABLE');
      const expected = smoke ? 24 : 1100;
      if (samples.length !== expected || receipts.length !== expected) fail('S9_INCOMPLETE');
      if (samples.some(({ result }, i) => result !== 'applied' || receipts[i] !== result)) fail('S9_VERDICT');
      const records = samples.map(row => ({ ...row, warmup: !smoke && row.index <= 100 }));
      if (smoke) return { records };
      const durations = records.slice(100).map(row => row.end_us - row.start_us);
      return { records, p50_ms: percentile(durations, .5) / 1000, p95_ms: percentile(durations, .95) / 1000 };
    },
  };
}
