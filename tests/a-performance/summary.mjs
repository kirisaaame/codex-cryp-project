// Validate one complete experiment at a time. Never drop a failed row or pool timings.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const headers = {
  play_latency: 'run_id,round_index,sample_index,is_warmup,command_id,result,start_offset_us,duration_us',
  certificate_latency: 'run_id,round_index,sample_index,certificate_case,error_category,start_offset_us,duration_us',
  dedup: 'run_id,round_index,pair_index,command_id,input_kind,result,original_status,revision_before,revision_after,extra_state_change',
};

function check(test, message) {
  if (!test) throw new Error(message);
}
function integer(s) {
  check(/^\d+$/.test(s) && Number.isSafeInteger(Number(s)), 'Expected a nonnegative safe integer');
  return Number(s);
}
function flag(s) {
  check(['true', 'false', '1', '0'].includes(s), 'Invalid boolean');
  return s === 'true' || s === '1';
}

// The template uses single-line identifiers, enum values, numbers and booleans.
function rows(name, csv) {
  const lines = csv.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  check(lines.shift() === headers[name], name + ': wrong header');
  const keys = headers[name].split(',');
  const rounds = Array.from({ length: 5 }, () => []);
  for (const [i, line] of lines.entries()) {
    const cells = line.split(',');
    check(cells.length === keys.length && !line.includes('"'), name + ': invalid simple CSV at line ' + (i + 2));
    const r = Object.fromEntries(keys.map((k, j) => [k, cells[j]]));
    const group = rounds[integer(r.round_index) - 1];
    check(group && r.run_id.trim(), name + ': invalid run or round');
    group.push(r);
  }
  return rounds;
}
export function percentile(values, p) {
  check(values.length && p > 0 && p <= 1, 'Cannot rank an empty sample or invalid percentile');
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
}
function timing(batch, play) {
  const warmups = play ? 100 : 0;
  const count = play ? 1000 : 100;
  check(batch.length === count + warmups, 'Incomplete or oversized timing round');
  const ids = new Set(), samples = new Set(), times = [];
  let previous = -1;
  for (const [i, row] of batch.entries()) {
    const warm = play && flag(row.is_warmup);
    check(warm === (i < warmups), 'Warmup count or order mismatch');
    const key = [warm, integer(row.sample_index)].join('/');
    check(!samples.has(key), 'Duplicate sample index');
    samples.add(key);
    const start = integer(row.start_offset_us);
    check(start >= previous, 'Non-monotonic start offset');
    previous = start;
    if (play) {
      check(row.command_id.trim() && !ids.has(row.command_id), 'Duplicate command in unique play samples');
      ids.add(row.command_id);
      check(row.result === 'applied', 'Unexpected PlayCard result');
    } else {
      check(row.certificate_case === 'cert_untrusted' && row.error_category === 'cert_untrusted',
        'Certificate case or failure category mismatch');
    }
    const us = integer(row.duration_us);
    if (!warm) times.push(us);
  }
  return { count, warmups, p50_ms: percentile(times, 0.50) / 1000, p95_ms: percentile(times, 0.95) / 1000 };
}

function pairs(batch) {
  check(batch.length >= 2000 && batch.length % 2 === 0, 'Incomplete unique/duplicate pairs');
  const ids = new Set(), indices = new Set();
  const counts = { pairs: batch.length / 2, applied: 0, blocked: 0, falsePositive: 0,
    changed: 0, incomplete: 0, otherRejections: 0, conflicts: 0 };
  for (let i = 0; i < batch.length; i += 2) {
    const a = batch[i], b = batch[i + 1];
    const index = integer(a.pair_index);
    check(a.input_kind === 'unique' && b.input_kind === 'duplicate'
      && a.command_id.trim() && a.command_id === b.command_id && index === integer(b.pair_index)
      && !indices.has(index) && !ids.has(a.command_id), 'Unpaired or repeated input');
    indices.add(index);
    ids.add(a.command_id);
    const applied = a.result === 'applied' && integer(a.revision_after) === integer(a.revision_before) + 1;
    const changed = flag(b.extra_state_change) || integer(b.revision_before) !== integer(b.revision_after);
    const blocked = applied && b.result === 'duplicate' && b.original_status === 'applied' && !changed
      && integer(b.revision_before) === integer(a.revision_after);
    counts.applied += Number(applied);
    counts.falsePositive += Number(a.result === 'duplicate');
    counts.changed += Number(changed);
    counts.blocked += Number(blocked);
    for (const row of [a, b]) {
      if (['timeout', 'incomplete', ''].includes(row.result)) counts.incomplete++;
      else if (row.result === 'COMMAND_ID_CONFLICT') counts.conflicts++;
      else if (!['applied', 'duplicate'].includes(row.result)) counts.otherRejections++;
    }
  }
  return counts;
}

function rates(c) {
  return { ...c, blockedFraction: c.blocked / c.pairs, falsePositiveFraction: c.falsePositive / c.pairs };
}
// An independent deduplication run cannot claim either timing metric.
export function summarizeDedup(csv) {
  const batches = rows('dedup', csv);
  const runs = new Set(batches.flat().map(row => row.run_id));
  check(runs.size === 1, 'Do not mix experiment IDs');
  const totals = {};
  const rounds = batches.map((batch, i) => {
    const count = pairs(batch);
    for (const [k, v] of Object.entries(count)) totals[k] = (totals[k] ?? 0) + v;
    return { round: i + 1, ...rates(count) };
  });
  return { run_id: [...runs][0], rounds, dedup: rates(totals),
    valid: totals.applied === totals.pairs && totals.blocked === totals.pairs };
}
export function summarize(files) {
  const play = rows('play_latency', files.play_latency);
  const cert = rows('certificate_latency', files.certificate_latency);
  const totals = summarizeDedup(files.dedup);
  check([...play, ...cert].flat().every(r => r.run_id === totals.run_id), 'Do not mix experiment IDs');
  const rounds = play.map((batch, i) => {
    const { round, ...dedup } = totals.rounds[i];
    return { round, play: timing(batch, true), certificate: timing(cert[i], false), dedup };
  });
  const medians = type => Object.fromEntries(['p50_ms', 'p95_ms'].map(k =>
    [k, percentile(rounds.map(round => round[type][k]), 0.5)]));
  return { ...totals, rounds, play: medians('play'), certificate: medians('certificate') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    check(process.argv.length === 3, 'Usage: node tests/a-performance/summary.mjs <csv-directory>');
    const inputs = Object.fromEntries(Object.keys(headers).map(name =>
      [name, readFileSync(join(process.argv[2], name + '.csv'), 'utf8')]));
    const result = summarize(inputs);
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) process.exitCode = 1;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
