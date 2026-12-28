import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beginRun, checkCase } from './evidence.mjs';

test('real mode refuses to run the scripted suite, including mixed arguments', t => {
  const empty = mkdtempSync(join(tmpdir(), 'b15-no-handler-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const runner = fileURLToPath(new URL('../b14/run.mjs', import.meta.url));
  for (const args of [['--s5-real'], [empty, '--s5-real'], [empty, '--s5', '--s5-real'],
    [empty, '--s6-evidence'], [empty, '--s5', '--s6-evidence']]) {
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

function mixedRows() {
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
  return rows;
}

test('mixed FIFO preserves the last game sequence across Web replies and FIN', () => {
  const rows = mixedRows();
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

// Generate fresh, portable traces without requiring a Rust build or previous local runs.
function caseRows(name) {
  if (name === 'isolation') return mixedRows();
  const rows = [];
  function add(event, command, attempt = 1, fields = {}) {
    rows.push({ event, command, attempt: command ? attempt : undefined, ...fields });
  }
  function write(command, attempt = 1, variant = 'original') {
    add('writing', command, attempt, { variant });
    add('sent', command, attempt);
    add('HandlerCalled', command, attempt);
  }
  add('HelloAck', 'Q1');
  write('Q2');
  add('JoinRoomResult', 'Q2', 1, { status: 'applied', seq: 2 });
  if (name === 'early-fin') {
    write('Q3');
    write('Q4');
    add('StateUpdate', 'Q3', 1, { seq: 3 });
    add('early_fin', 'Q4', 1, { seq: 3 });
  } else if (name === 'retries') {
    for (let i = 1; i <= 25; i++) {
      write('Q3', i, i === 23 ? 'reordered' : i === 24 ? 'modified' : 'original');
      const [status, code] = i === 1 ? ['applied', null] : i === 24 ?
        ['rejected', 'COMMAND_ID_CONFLICT'] : ['duplicate', 'DUPLICATE_COMMAND'];
      add('CommandResult', 'Q3', i, { status, code, revision: 6, seq: i + 2,
        original_revision: status === 'duplicate' ? 6 : null });
    }
    add('close');
  }
  add('Disconnected');
  const first = rows.map(row => ({ ...row, connection: 'C1', room: 'R1' }));
  if (name === 'B14-04') first.push(...rows.map(row => ({ ...row, connection: 'C2', room: 'R2' })));
  return first;
}

function trace(run, name, rows) {
  return { run, case: name, mode: 'tools', formal: 'pending',
    unobserved: ['Enqueued', 'Dequeued', 'Decided', 'Cleaned'],
    observations: rows.map((row, i) => ({ ...row, order: i + 1 })) };
}

test('match sync and play outcomes by command, variant and attempt, including the final retry', () => {
  for (const [name, event, attempt, patch] of [
    ['early-fin', 'StateUpdate', 1, { command: 'Q4' }],
    ['early-fin', 'early_fin', 1, { event: 'StateUpdate' }],
    ['retries', 'CommandResult', 1, { status: 'duplicate' }],
    ['retries', 'CommandResult', 12, { original_revision: 7 }],
    ['retries', 'writing', 23, { variant: 'original' }],
    ['retries', 'CommandResult', 24, { code: 'DUPLICATE_COMMAND' }],
    ['retries', 'writing', 25, { variant: 'modified' }],
    ['retries', 'CommandResult', 25, { status: 'applied' }],
  ]) {
    const rows = caseRows(name);
    Object.assign(rows.find(r => r.event === event && r.attempt === attempt), patch);
    assert.equal(checkCase(trace('r', name, rows), 'r', name), false, name + ' ' + event + ' ' + attempt);
  }
});

test('a disconnect can leave a request unanswered', () => {
  const rows = caseRows('loss').filter(r => r.event !== 'JoinRoomResult');
  assert.ok(checkCase(trace('r', 'loss', rows), 'r', 'loss'));
});

const variants = [
  ['complete traces', 'retries', () => false, 0],
  ['missing early FIN', 'early-fin', r => r.event === 'early_fin', 1],
  ['missing last receipt', 'retries', r => r.event === 'CommandResult' && r.attempt === 25, 1],
  ['missing entire play', 'retries', r => r.command === 'Q3', 100],
  ['missing C2 FIN', 'isolation', r => r.connection === 'C2' && r.event === 'FIN', 1],
];
for (const [label, target, omit, count] of variants) {
  test('case and run agree on ' + label, t => {
    const root = mkdtempSync(join(tmpdir(), 'b15-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const run = beginRun(root, root);
    const expected = count === 0;
    for (const name of ['B14-01', 'B14-02', 'B14-03', 'B14-04', 'loss', 'isolation',
      'lobby', 'early-fin', 'retries', 'interleaved']) {
      const rows = caseRows(name);
      const kept = name === target ? rows.filter(row => !omit(row)) : rows;
      if (name === target) assert.equal(rows.length - kept.length, count);
      const data = trace(run.run, name, kept);
      writeFileSync(join(run.dir, name + '.json'), JSON.stringify(data));
      assert.equal(checkCase(data, run.run, name), name !== target || expected, name);
    }
    assert.equal(run.finish(true), expected);
    const report = JSON.parse(readFileSync(join(run.dir, 'result.json')));
    assert.equal(report.result, expected ? 'passed' : 'failed');
    assert.deepEqual(report.cases.filter(c => !c.evidence).map(c => c.case), expected ? [] : [target]);
    assert.equal(report.formal, 'pending');
    assert.equal(report.a11.filter(c => c.result === 'pending').length, 16);
  });
}
