// Synthetic adapter input only. No timings from this file are experimental evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schedule, convert, collect } from './prepare.mjs';
import { summarize } from './summary.mjs';

const run = 'a14-1234567890abcdef';
function* observations() {
  let seq = 0;
  for (const p of schedule(run)) {
    const { type, index } = p;
    const start_us = index * 2000;
    if (type === 'certificate') {
      yield { ...p, start_us, end_us: start_us + 800, client: 'native', fixture: 1, fresh: true,
        error: 'cert_untrusted' };
    } else if (type === 'play') {
      yield { ...p, start_us, end_us: start_us + (p.warmup ? 1900 : 1010), command: 'Q' + ++seq, result: 'applied' };
    } else {
      const unique = type === 'unique';
      if (unique) seq++;
      const before = index + (unique ? 0 : 1);
      yield { ...p, command: 'Q' + seq, session: p.round, intent: seq, before, after: index + 1,
        viewBefore: before, viewAfter: index + 1, ...(unique ? { result: 'applied' }
          : { result: 'duplicate', original: 'applied' }) };
    }
  }
}
const rows = [...observations()];
const modify = (index, patch) => rows.with(index, { ...rows[index], ...patch });

test('five scheduled rounds feed the existing CSV calculator without pooling or warmup leakage', () => {
  assert.equal(rows.length, 16000);
  const { files, problems } = convert(run, rows);
  assert.equal(problems.length, 0);
  const result = summarize(files);
  assert.ok(result.valid);
  assert.equal(result.play.p95_ms, 1.01);
  assert.equal(result.certificate.p50_ms, 0.8);
  assert.equal(result.dedup.pairs, 5000);
  assert.equal(result.dedup.blocked, 5000);
  assert.deepEqual(result.rounds.map(r => r.play.warmups), [100, 100, 100, 100, 100]);
});
test('reject chat traffic instead of counting or skipping it in the five game rounds', () => {
  // Use only synthetic type tags and counts. No chat body or session data.
  for (const type of ['chat', 'record', 'relay']) {
    assert.throws(() => convert(run, modify(100, { type })), /Schedule mismatch/);
  }
  const mixed = rows.toSpliced(101, 0, { node: 'relay', source: 'server', result: 'written' });
  assert.throws(() => convert(run, mixed), /Schedule mismatch/);
  assert.throws(() => convert(run, modify(100, { chat_events: [] })), /Schedule mismatch/);
});
test('bad boundaries, mixed runs, missing or surplus rows, raw values and crossed pairs stop conversion', () => {
  for (const input of [rows.slice(0, -1), rows.concat(rows[0]), modify(0, { run: 'other' }),
    modify(1, { index: 9 }), modify(1, { warmup: false }), modify(3, { command: 'Q1' }),
    modify(4, { start_us: 1 }), modify(4, { end_us: 2 }), modify(0, { command: '=private_id' }),
    modify(2, { raw: 'not-for-output' }), modify(1201, { intent: 5 }), modify(1201, { session: 3 }),
    modify(1201, { command: 'Q999' }), modify(1201, { viewAfter: null })]) {
    assert.throws(() => convert(run, input));
  }
});
test('client split, changed fixture, resumption, timeout, reset and non-revision state changes are counted', () => {
  const input = structuredClone(rows);
  input[1101].client = 'browser';
  input[1102].fixture = 3;
  input[1103].fresh = false;
  input[1104].error = 'timeout';
  input[1201].viewAfter = 9;
  input[1203].viewBefore = 99;
  const result = convert(run, input);
  assert.deepEqual(result.problems.map(x => x.reason), ['certificate_control', 'certificate_control',
    'certificate_control', 'timeout', 'duplicate_failed', 'reset_between_pair', 'duplicate_failed']);
  assert.match(result.files.dedup, /duplicate,duplicate,applied,2,2,true/);
  assert.match(result.files.certificate_latency, /cert_untrusted,timeout/);
});
test('a failed run retains all rows apart from clean reports and cannot be overwritten', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sgl-a14-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(join(dir, 'plan.json'), JSON.stringify({ run }));
  const failed = modify(0, { result: 'RATE_LIMITED' });
  writeFileSync(join(dir, 'observations.jsonl'), failed.map(x => JSON.stringify(x)).join('\r\n'));
  const result = collect(dir);
  assert.equal(result.samplesValid, false);
  assert.equal(result.problems[0].line, 1);
  assert.equal(existsSync(join(dir, 'samples')), false);
  const csv = readFileSync(join(dir, 'invalid', 'play_latency.csv'), 'utf8');
  assert.match(csv, /RATE_LIMITED/);
  assert.equal(csv.trimEnd().split('\n').length, 5501);
  assert.throws(() => collect(dir));
});

test('clean synthetic collection writes three CSVs and a recomputable summary', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sgl-a14-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(join(dir, 'plan.json'), JSON.stringify({ run }));
  writeFileSync(join(dir, 'observations.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const result = collect(dir);
  assert.ok(result.samplesValid);
  const files = Object.fromEntries(['play_latency', 'certificate_latency', 'dedup'].map(k =>
    [k, readFileSync(join(dir, 'samples', k + '.csv'), 'utf8')]));
  assert.deepEqual(summarize(files), result.statistics);
  assert.throws(() => collect(dir));
});
