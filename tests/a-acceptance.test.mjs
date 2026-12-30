import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rules, secondary } from './a-acceptance/cases.mjs';
import { template, check } from './a-acceptance/check.mjs';
import { assessAiStop, assessEmptyStop, shutdownFailure } from './a-acceptance/ai-shutdown.mjs';
import { project } from './a-acceptance/trace.mjs';
import { verifyPair } from './a-acceptance/chat-pair.mjs';

const commit = 'a'.repeat(40);
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
function sample(stage) {
  const report = template(stage, commit);
  for (const [id, row] of Object.entries(report.cases)) {
    for (const key of Object.keys(row.links)) row.links[key] = [id === 'S7-02' ? 2 : id === 'S7-03' ? 3 : 1, Number(id.slice(-2))];
    for (const [key, expected] of Object.entries(rules[id])) {
      row.observed[key] = typeof expected === 'function' ? 3000 : structuredClone(expected);
    }
  }
  return report;
}

for (const [stage, file, count] of [['S6', '页面专项验收', 16], ['S7', '实验验收', 18]]) {
  test(stage + ' rule inventory matches the reviewed table, blank inputs are not results', () => {
    const doc = read('../docs/progress/A-13-' + stage + file + '.md');
    const inventory = [...doc.matchAll(/^\| (S[67]-\d{2}) · (P[01]) \|/gm)].map(m => m.slice(1, 3));
    const blank = check(template(stage, commit));
    assert.deepEqual(blank.rows.map(r => [r.id, r.priority]), inventory);
    assert.equal(blank.totals.pending, count);
    assert.equal(blank.p0Matched, false);
    assert.equal(check(sample(stage)).totals.matched, count);
    const onlyP0 = sample(stage);
    for (const id of secondary) delete onlyP0.cases[id];
    assert.ok(check(onlyP0).p0Matched);
  });
  test(stage + ' a single missing source or changed run blocks the relevant P0', () => {
    const report = sample(stage);
    const row = report.cases[stage + '-01'];
    delete row.links.room;
    assert.equal(check(report).totals.incomplete, 1);
    row.links.room = [2, 1];
    assert.deepEqual(check(report).rows[0].failed, ['correlation']);
    assert.equal(check(report).p0Matched, false);
  });
}

test('WS fallback, pre-Hello join, early timeout, duplicate play, late exit and replay fail', () => {
  const r = sample('S6');
  const change = (n, fields) => Object.assign(r.cases['S6-' + n].observed, fields);
  change('01', { sockets: 1, transport: 'wss' });
  change('02', { earlyJoins: 1 });
  change('08', { waitingMs: 2999, autoResends: 1 });
  change('11', { exitMs: 3001, closesPerPeer: [1, 0] });
  change('13', { animations: 3 });
  change('14', { replaySends: 1 });
  assert.equal(check(r).totals.failed, 6);
});
test('timeout, swapped SAN, early Hello, replay commit, missing sync and residue do not pass S7', () => {
  const r = sample('S7');
  const change = (n, fields) => Object.assign(r.cases['S7-' + n].observed, fields);
  change('02', { diagnosis: 'timeout', hello: 1 });
  change('03', { diagnosis: 'cert_untrusted' });
  change('07', { commits: [0, 1, 2], enemyHp: [60, 54, 48] });
  change('09', { originalRetained: false });
  for (const n of ['11', '12', '13']) change(n, { synced: false, decisions: 1 });
  change('17', { bindings: 1 });
  change('18', { keyLogDisabled: false });
  assert.equal(check(r).totals.failed, 9);
  change('07', { commits: [0, 1] });
  assert.throws(() => check(r));
});
test('unexpected fields, nested values and non-allowlisted strings never enter reports', () => {
  for (const fields of [
    { private_key: 'canary' }, { scenario: 'user@example.org' }, { status: ['canary'] },
    { commits: '1' }, { transport: 'https://localhost:3000/?room=canary' },
  ]) {
    const r = sample('S7');
    Object.assign(r.cases['S7-01'].observed, fields);
    assert.throws(() => check(r), /^Error: Unexpected evidence/);
  }
  assert.throws(() => template('S7', 'bad'));
  const script = fileURLToPath(new URL('./a-acceptance/check.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'check', 'canary-not-found'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.doesNotMatch(result.stdout + result.stderr, /canary/);
});

// Restore local identities for the real four-path WS regression fixture, not S7 inputs.
const baseline = JSON.parse(read('./baseline/web-traces.json'));
function exported(record) {
  const { scenario, traces } = structuredClone(record);
  for (const t of traces) {
    t.command_id = 'local-secret-' + t.command;
    t.attempt_id = 'private-' + t.attempt;
    for (const e of t.events) Object.assign(e, {
      command_id: t.command_id, trace_id: t.command_id, raw: 'private-frame',
    });
  }
  return { transport: 'ws_unencrypted', scenario, traces, room_id: 'secret', private_key: 'do-not-export' };
}
test('four real WS baseline shapes stay diagnostic and lose identifiers, frames and private values', () => {
  assert.equal(baseline.length, 4);
  for (const raw of baseline) {
    const output = project(exported(raw));
    assert.ok(output.diagnosticOnly);
    assert.equal(output.sensitiveFindings, 1);
    assert.doesNotMatch(JSON.stringify(output), /local-secret|private|frame|room_id|do-not-export/);
    if (raw.scenario === 'duplicate_request') {
      assert.deepEqual(output.rows.map(x => [x.command, x.attempt, x.commits]), [[1, 1, 1], [1, 2, 0]]);
    }
  }
});
test('wrong command, reused attempt, instructional dedup and forged state commit are rejected', () => {
  const duplicate = exported(baseline.find(x => x.scenario === 'duplicate_request'));
  for (const change of [
    (a, b) => { b.events[0].command_id = 'stray'; },
    (a, b) => { b.attempt_id = a.attempt_id; },
    (a, b) => { b.events.find(e => e.node === 'dedup').source = 'teaching_model'; },
    (a, b) => { b.events.push(a.events.find(e => e.node === 'state_commit')); },
  ]) {
    const copy = structuredClone(duplicate);
    change(...copy.traces);
    assert.throws(() => project(copy));
  }
  const forged = exported(baseline.find(x => x.scenario === 'forged_value'));
  forged.traces[0].events.push({ ...forged.traces[0].events[0], node: 'state_commit' });
  assert.throws(() => project(forged));
});

test('the scan counts nested secrets without echoing their locations or contents', () => {
  const raw = exported(baseline[0]);
  delete raw.private_key;
  assert.equal(project(raw).sensitiveFindings, 0);
  raw.traces[0].events[0].unknown = [{ self_hand: [1], privateKey: 'canary' },
    'https://localhost/?room=canary', '-----BEGIN PRIVATE KEY-----'];
  assert.equal(project(raw).sensitiveFindings, 4);
  assert.doesNotMatch(JSON.stringify(project(raw)), /canary|self_hand|localhost|PRIVATE KEY/);
  raw.scenario = 'cert_hostname';
  assert.throws(() => project(raw));
});

test('wrong SAN cannot reuse the CA trial, unknown fields need separate observations in one room', () => {
  const r = sample('S7');
  for (const key of ['page', 'transport', 'room']) {
    r.cases['S7-03'].links[key] = [2, 3];
    r.cases['S7-12'].links[key] = [1, 11];
    r.cases['S7-14'].links[key] = [9, 14];
  }
  assert.deepEqual(check(r).rows.filter(x => x.failed.includes('isolation')).map(x => x.id),
    ['S7-03', 'S7-12', 'S7-14']);
});

const stop = 'event=room_shutdown rooms=1 connections=1 bindings=1 cache_entries=2 ai_tasks=1';
const empty = 'event=room_shutdown rooms=0 connections=0 bindings=0 cache_entries=0 ai_tasks=0';
const reclaimed = 'event=room_reclaimed rooms=0 bindings=0 cache_entries=0 ai_tasks=0';
const udp = 'session=1 event=udp port=1 rx=3 tx=4 rx_bytes=70 tx_bytes=80';
const closed = ['server_shutdown', 'fin', 'callback'];

test('S7 AI shutdown requires one stop and one reclamation across the whole process', () => {
  assert.equal(assessAiStop([stop, reclaimed, udp], closed).ok, true);
  for (const lines of [[stop], [reclaimed], [reclaimed, stop], [empty, reclaimed],
    [stop, reclaimed, empty, reclaimed], [stop, stop, reclaimed], [stop, reclaimed, reclaimed],
    [stop.replace('connections=1', 'connections=2'), reclaimed],
    [stop.replace(' bindings=1', ''), reclaimed], [stop, reclaimed.replace('ai_tasks=0', 'ai_tasks=1')]]) {
    assert.equal(assessAiStop([...lines, udp], closed).ok, false);
  }
});

test('S7 AI shutdown checks UDP and one RoomClosed before FIN and callback independently', () => {
  assert.equal(assessAiStop([stop, reclaimed], closed).ok, false);
  for (const events of [['fin', 'callback'], ['server_shutdown', 'callback', 'fin'],
    ['server_shutdown', ...closed], ['disconnect', 'fin', 'callback']]) {
    assert.equal(assessAiStop([stop, reclaimed, udp], events).ok, false);
  }
  const result = assessAiStop([stop, reclaimed, empty, reclaimed, udp], closed);
  assert.deepEqual(result, { ok: false, counts: true, udp: true, notified: true,
    shutdownLines: 2, reclaimedLines: 2 });
});

test('S7 empty process stops once without a client or an AI room', () => {
  const init = 'event=room_init rooms=0';
  const lines = [init, empty, reclaimed];
  assert.deepEqual(assessEmptyStop(lines), {
    ok: true, counts: true, idle: true, shutdownLines: 1, reclaimedLines: 1,
  });
  for (const invalid of [[empty, reclaimed], [init, stop, reclaimed], [init, reclaimed, empty],
    [init, empty], [...lines, empty, reclaimed], [init, 'session=1 event=incoming', empty, reclaimed],
    [init, 'event=room_enqueued', empty, reclaimed], [init, empty, reclaimed.replace('rooms=0', 'rooms=1')]]) {
    assert.equal(assessEmptyStop(invalid).ok, false);
  }
});

test('S7 probe reports the launcher alias even before the first room line, without raw errors', () => {
  const alias = 'B17-0123456789abcdef0123';
  const timeout = { code: 'ROOM_READY_TIMEOUT', message: '隔离启动超时 ' + alias };
  assert.equal(shutdownFailure(timeout), 'ROOM_READY_TIMEOUT ' + alias);
  assert.equal(shutdownFailure(new Error('隔离启动或运行失败 ' + alias)), 'ROOM_FAILED ' + alias);
  for (const message of ['unrelated ' + alias, timeout.message + ' extra', '隔离启动超时 ../raw',
    timeout.message + '\nprivate', '隔离启动超时 B17-123']) {
    assert.equal(shutdownFailure({ ...timeout, name: 'private', message }), 'probe error');
  }
  assert.equal(shutdownFailure({ message: timeout.message }), 'probe error');
});

test('S7 AI probe keeps only a fixed observation stage and a local alias after launch', () => {
  const alias = 'B17-0123456789abcdef0123';
  const error = new Error('private material from page or process');
  for (const stage of ['browser', 'launch', 'observe', 'navigate', 'join', 'end-turn', 'stop',
    'callback', 'read-events', 'teardown']) {
    assert.equal(shutdownFailure(error, { stage, alias }), 'probe error stage=' + stage + ' ' + alias);
  }
  assert.equal(shutdownFailure(error, { stage: 'stop', alias: alias + '/raw' }), 'probe error stage=stop');
  assert.equal(shutdownFailure(error, { stage: 'private', alias }), 'probe error');
  assert.equal(shutdownFailure(new Error('隔离启动或运行失败 ' + alias), { stage: 'launch' }),
    'ROOM_FAILED ' + alias);
});

function chatRound() {
  const peers = [0, 1, 2, 3].map(i => (i < 2 ? [1, 2] : [1]).map(generation => {
    const row = { generation, relay: [], received: [], terminated: 1 };
    for (let seq = 1; seq <= (i < 2 ? 2 : 3); seq++) {
      for (const status of ['queued', 'written']) {
        row.relay.push([generation, i % 2 ? 'r2i' : 'i2r', seq, status]);
      }
      row.received.push([generation, i % 2 ? 'i2r' : 'r2i', seq]);
    }
    return row;
  }));
  const lines = [
    'event=chat_bound generation=1', 'event=chat_bound generation=1',
    'event=chat_forwarded records=8', 'event=chat_written records=8',
    'event=chat_closed generation=1 cause=ENDED',
    'event=chat_forwarded records=2', 'event=chat_written records=2',
    'event=chat_bound generation=2',
    'event=chat_forwarded records=4', 'event=chat_written records=4',
    'event=chat_closed generation=1 cause=ENDED', 'event=chat_closed generation=2 cause=ENDED',
    'event=room_cleaned cause=left', 'event=room_cleaned cause=left',
    'event=room_shutdown rooms=0 connections=0 bindings=0 cache_entries=0 ai_tasks=0',
  ];
  return { peers, lines };
}

test('two rooms share generation 1 and 14 records need 28 relay frames', () => {
  const { peers, lines } = chatRound();
  assert.deepEqual(verifyPair(peers, lines), {
    bound: [1, 1, 2], closed: [1, 1, 2], queued: 14, written: 14,
    relayFrames: 28, received: 14, terminated: 6,
  });
});

test('equal totals cannot mask a stale, duplicate, misdirected or misplaced receipt', () => {
  for (const bad of [[1, 'i2r', 1, 'written'], [2, 'i2r', 1, 'queued'],
    [2, 'r2i', 1, 'written'], [2, 'i2r', 2, 'written']]) {
    const { peers, lines } = chatRound();
    peers[0][1].relay[1] = bad;
    assert.throws(() => verifyPair(peers, lines));
  }
});

test('a record delivered to the wrong room or an unfinished Worker fails the round', () => {
  const { peers, lines } = chatRound();
  peers[0][0].received.push(peers[2][0].received.pop());
  assert.throws(() => verifyPair(peers, lines));
  const fresh = chatRound();
  fresh.peers[1][1].terminated = 0;
  assert.throws(() => verifyPair(fresh.peers, fresh.lines));
});

test('room counts must match one run and both cleanups precede shutdown', () => {
  const { peers, lines } = chatRound();
  for (const invalid of [
    lines.concat(lines),
    lines.map(l => l.replace('written records=8', 'written records=7')),
    lines.map(l => l.replace('closed generation=2', 'closed generation=1')),
    lines.map(l => l.replace('shutdown rooms=0', 'shutdown rooms=2')),
    [...lines.slice(0, -2), lines.at(-1), lines.at(-2)],
    lines.slice(0, -1),
  ]) assert.throws(() => verifyPair(peers, invalid));
});
