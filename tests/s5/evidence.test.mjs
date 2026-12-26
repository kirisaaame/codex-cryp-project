import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beginRun, checkCase } from './evidence.mjs';

test('real mode refuses to run the scripted suite, including mixed arguments', () => {
  const runner = fileURLToPath(new URL('../b14/run.mjs', import.meta.url));
  for (const args of [['--s5-real'], ['.', '--s5-real'], ['.', '--s5', '--s5-real']]) {
    const result = spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /S5_HANDLER_UNAVAILABLE/);
    assert.equal(result.stdout, '');
  }
});

test('runs cannot overwrite one another or pass with missing case reports', t => {
  const root = mkdtempSync(join(tmpdir(), 'b15-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = beginRun(root, root);
  const second = beginRun(root, root);
  assert.notEqual(first.run, second.run);
  assert.equal(first.finish(true), false);
  assert.equal(second.finish(false), false);
  assert.throws(() => first.finish(false), { code: 'EEXIST' });
  for (const { dir, run } of [first, second]) {
    const report = JSON.parse(readFileSync(join(dir, 'result.json')));
    assert.equal(report.result, 'failed');
    assert.equal(report.run, run);
    assert.equal(report.formal, 'pending');
    assert.ok(report.cases.every(row => row.evidence === null));
    assert.ok(!JSON.stringify(report).includes(root));
  }
});

test('validate run, case, room, attempt, terminal events and observation gaps', () => {
  const caseData = {
    run: 'run-A', case: 'sample', mode: 'tools', formal: 'pending',
    unobserved: ['Enqueued', 'Dequeued', 'Decided', 'Cleaned'],
    observations: [
      { event: 'HelloAck', command: 'Q1', attempt: 1 },
      { event: 'writing', command: 'Q2', attempt: 1 },
      { event: 'JoinRoomResult', command: 'Q2', attempt: 1, room: 'R1' },
      { event: 'StateUpdate', room: 'R1' },
      { event: 'Disconnected' },
    ].map((row, i) => ({ ...row, connection: 'C1', order: i + 1 })),
  };
  const valid = data => checkCase(data, 'run-A', 'sample');
  assert.ok(valid(caseData));
  for (const change of [
    d => { d.run = 'run-B'; }, d => { d.case = 'other'; },
    d => { d.observations[2].attempt = 2; }, d => { d.observations[3].attempt = 1; },
    d => { d.observations[3].room = 'R2'; }, d => { d.observations[2].connection = 'C2'; },
    d => d.observations.pop(), d => d.unobserved.pop(), d => { d.formal = 'passed'; },
  ]) {
    const corrupted = structuredClone(caseData);
    change(corrupted);
    assert.equal(valid(corrupted), false);
  }
});

test('mixed FIFO preserves the last game sequence across Web replies and FIN', () => {
  const rows = [
    ['HelloAck', 1, 'Q1'], ['Disconnected'], ['HelloAck', 1, 'Q2'],
    ['writing', 2, 'Q3'], ['StateUpdate', 3, 'Q3'],
    ['writing', 3, 'Q4'], ['writing', 3, 'Q5'],
    ['HandlerCalled', undefined, 'Q4'], ['HandlerCalled', undefined, 'Q5'], ['ControlResult', 3, 'Q4'],
    ['StateUpdate', 4], ['LeaveRoomResult', 5, 'Q5'], ['Disconnected'], ['FIN', 5],
  ].map(([event, seq, command], i) => ({
    order: i + 1, connection: i < 2 ? 'C1' : 'C2', room: 'R1', event, seq, command,
    attempt: command ? 1 : undefined,
  }));
  Object.assign(rows[9], { status: 'rejected', code: 'ALREADY_JOINED' });
  rows[11].status = 'applied';
  const valid = observations => checkCase({
    run: 'r', case: 'isolation', mode: 'tools', formal: 'pending', observations,
    unobserved: ['Enqueued', 'Dequeued', 'Decided', 'Cleaned'],
  }, 'r', 'isolation');
  assert.ok(valid(rows));
  for (const change of [
    r => { r[9].seq++; }, r => { r[10].seq++; }, r => { r[11].seq--; },
    r => { r[7].command = 'Q5'; r[8].command = 'Q4'; },
    r => { r[10].event = 'FIN'; }, r => r.pop(),
  ]) {
    const broken = structuredClone(rows);
    change(broken);
    assert.equal(valid(broken), false);
  }
});
