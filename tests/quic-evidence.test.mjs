import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createEvidence, exportEvidence } from '../prototypes/quic-echo/evidence/store.mjs';
import { parseObservation, projectRecord } from '../prototypes/quic-echo/evidence/records.mjs';
import { traceIndex } from '../prototypes/quic-echo/evidence/trace-index.mjs';

const sentinel = 'PRIVATE_TEST_SENTINEL';
const connection = randomUUID(), command = randomUUID(), instance = randomUUID();
const hello = 'event=server_hello tls=1.3 suite=TLS_AES_256_GCM_SHA384 group=X25519 selected_psk=false';
const lines = [
  'session=1 event=incoming port=50301 peer=127.0.0.1:50302', hello,
  'session=1 event=accepted alpn=h3 peer=127.0.0.1:50302',
  'session=1 event=stream early=false connection_id=' + connection,
  'event=decode connection_id=' + connection + ' command_id=' + command + ' result=passed',
  'session=1 event=queued seq=1 code=HelloAck fatal=false id=' + command,
  'session=1 event=written seq=1',
  'session=1 event=udp port=50301 peer=127.0.0.1:50302 rx=1 tx=2 rx_bytes=234 tx_bytes=345',
  'session=1 event=closed',
];
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'sgl-b08-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function sample(root, messages = lines, options = {}) {
  const config = { run_id: randomUUID(), scenario: 'normal', fixture: 'trusted' };
  const writer = createEvidence(config, { root, ...options });
  const rust = line => writer.record({ event: 'rust', pid: 99, ...parseObservation(line), payload: sentinel });
  rust('event=instance server_instance_id=' + instance);
  writer.record({ event: 'running', pid: 99, tcpPort: 50300, udpPort: 50301,
    fingerprint: Array(32).fill('AA').join(':'), private_key: sentinel });
  for (const line of messages) rust(line);
  rust('event=stopped');
  writer.record({ event: 'closed', expected: true, stopped: true, forced: false, code: 0 });
  const summary = writer.finish();
  return { ...config, ...summary, dir: join(root, 'quic', config.run_id) };
}

test('evidence follows request attempts and UDP back to a single process and handshake', t => {
  const root = setup(t);
  const retry = [lines[4], lines[5].replace('seq=1', 'seq=2'), 'session=1 event=written seq=2'];
  const run = sample(root, [...lines.slice(0, 7), ...retry, ...lines.slice(7)]);
  assert.equal(run.coverage, 'complete');
  const { index, records } = JSON.parse(readFileSync(exportEvidence(run.run_id, root)));
  const [c] = index.connections;
  assert.equal(c.pid, 99);
  assert.equal(c.connection_id, connection);
  assert.equal(c.server_instance_id, instance);
  assert.equal(records[c.server_hello - 1].group, 'X25519');
  assert.equal(records[c.udp - 1].tx_bytes, 345);
  assert.deepEqual(c.requests.map(r => [r.command_id, r.message_seq]), [[command, 1], [command, 2]]);
  assert.ok(c.requests.every(r => r.decode < r.queued && r.queued < r.written));
  assert.ok(records.every((r, i) => r.run_id === run.run_id && r.elapsed_us >= (records[i-1]?.elapsed_us ?? 0)));
});

test('missing observations do not imply transport failure, nor do overlapping handshakes get guessed', t => {
  const root = setup(t);
  const missing = sample(root, lines.filter(l => !l.includes('event=udp')));
  assert.equal(missing.coverage, 'incomplete');
  assert.equal(missing.failures, 0);
  const rejected = sample(root, [...lines.slice(0, 2), 'session=1 event=error', 'session=1 event=closed']);
  assert.equal(rejected.coverage, 'complete');
  assert.equal(rejected.failures, 1);
  const ambiguous = sample(root, [lines[0], lines[0].replace('session=1', 'session=2'), ...lines.slice(1)]);
  const { connections } = JSON.parse(readFileSync(join(ambiguous.dir, 'index.json')));
  assert.equal(ambiguous.coverage, 'incomplete');
  assert.ok(connections.every(c => !c.server_hello));
  assert.equal(sample(root, []).coverage, 'incomplete');
  const skipped = sample(root, lines.map(line => line.replace('seq=1', 'seq=2')));
  assert.equal(skipped.coverage, 'incomplete');
  assert.equal(skipped.failures, 0);
});

test('whitelists reject untrusted event values, extra fields, dumped frames and unrelated export files', t => {
  const root = setup(t);
  const run = sample(root, [...lines, 'event=' + sentinel, 'event=decode result=' + sentinel,
    'session=2 event=queued seq=1 code=' + sentinel + ' fatal=false id=' + command,
    '-----BEGIN PRIVATE KEY-----', 'CLIENT_RANDOM ' + sentinel, JSON.stringify({ self_hand: [sentinel] })]);
  assert.equal(run.coverage, 'incomplete');
  for (const file of readdirSync(run.dir)) assert.doesNotMatch(readFileSync(join(run.dir, file), 'utf8'),
    /PRIVATE_TEST_SENTINEL|PRIVATE KEY|CLIENT_RANDOM|self_hand|payload|127\.0\.0\.1/);
  writeFileSync(join(run.dir, 'secret.txt'), sentinel);
  const indexPath = join(run.dir, 'index.json');
  const index = JSON.parse(readFileSync(indexPath));
  index.connections[0].secret = sentinel;
  writeFileSync(indexPath, JSON.stringify(index));
  const exported = readFileSync(exportEvidence(run.run_id, root), 'utf8');
  assert.doesNotMatch(exported, /PRIVATE_TEST_SENTINEL|secret.txt|payload|self_hand|127\.0\.0\.1/);
  assert.throws(() => exportEvidence('../other', root));
  appendFileSync(join(run.dir, 'events.jsonl'), '{"token":"bad"}\n');
  assert.throws(() => exportEvidence(run.run_id, root));
});

test('ordinary rotation keeps at most five files, foreign files and earlier samples survive', t => {
  const root = setup(t);
  const logs = join(root, 'logs');
  mkdirSync(logs);
  writeFileSync(join(logs, 'web-1.jsonl'), sentinel);
  const original = sample(root, lines, { maxBytes: 640 });
  const before = readFileSync(join(original.dir, 'events.jsonl'));
  const rotated = sample(root, lines, { maxBytes: 640 });
  assert.equal(rotated.coverage, 'complete');
  const files = readdirSync(logs).filter(f => f.startsWith('quic-'));
  assert.equal(files.length, 5);
  for (const file of files) {
    const bytes = readFileSync(join(logs, file));
    assert.ok(bytes.length <= 640);
    assert.doesNotMatch(bytes.toString(), /PRIVATE_TEST_SENTINEL/);
  }
  assert.equal(readFileSync(join(logs, 'web-1.jsonl'), 'utf8'), sentinel);
  assert.deepEqual(readFileSync(join(original.dir, 'events.jsonl')), before);
});

test('I/O failure warns without aborting the game or publishing a complete result', t => {
  for (const blocked of ['quic', 'logs']) {
    const root = setup(t), warnings = [];
    writeFileSync(join(root, blocked), sentinel);
    const run = sample(root, lines, { warn: message => warnings.push(message) });
    assert.equal(run.coverage, 'incomplete');
    assert.ok(warnings.some(w => w.includes('证据') && w.includes(run.run_id)));
    assert.throws(() => exportEvidence(run.run_id, root));
  }
});

test('an unmarked file in a rotation slot is never removed', t => {
  const root = setup(t);
  mkdirSync(join(root, 'logs'));
  const foreign = join(root, 'logs', 'quic-4.jsonl');
  writeFileSync(foreign, sentinel);
  const warnings = [];
  const run = sample(root, lines, { maxBytes: 640, warn: message => warnings.push(message) });
  assert.equal(run.coverage, 'incomplete');
  assert.equal(warnings.length, 1);
  assert.equal(readFileSync(foreign, 'utf8'), sentinel);
});

test('losing raw rows before finalization prevents publishing the index', t => {
  const root = setup(t);
  const config = { run_id: randomUUID(), scenario: 'normal', fixture: 'trusted' };
  const dir = join(root, 'quic', config.run_id), warnings = [];
  const writer = createEvidence(config, { root, warn: message => warnings.push(message) });
  writer.record({ event: 'preparing' });
  writeFileSync(join(dir, 'events.jsonl'), '');
  writer.record({ event: 'aborted' });
  assert.equal(writer.finish().coverage, 'incomplete');
  assert.ok(warnings.length);
  assert.ok(!readdirSync(dir).includes('index.json'));
});

const quick = randomUUID();
const mixed = [
  ...lines.slice(0, 7),
  lines[4].replace(command, quick),
  'session=1 event=queued seq=2 code=ControlResult fatal=false id=' + quick,
  'session=1 event=written seq=2',
  'session=1 event=queued seq=3 code=StateUpdate fatal=false id=null',
  'session=1 event=written seq=3',
  'session=1 event=queued seq=4 code=RoomClosed fatal=false id=null',
  'session=1 event=written seq=4',
  'session=1 event=fin seq=4', 'session=1 event=disconnected', ...lines.slice(7),
];

test('Web controls consume a write slot only, pushes are independent of requests', t => {
  const root = setup(t);
  const run = sample(root, mixed);
  assert.equal(run.coverage, 'complete');
  const { index, records } = JSON.parse(readFileSync(exportEvidence(run.run_id, root)));
  const [c] = index.connections;
  assert.deepEqual(c.requests.map(r => [r.write_seq, r.message_seq]), [[1, 1], [2, null]]);
  assert.deepEqual(c.pushes.map(r => [r.write_seq, r.message_seq]), [[3, 2], [4, 3]]);
  assert.equal(records[c.fin - 1].write_seq, 4);
  assert.ok(c.fin < c.disconnected && c.disconnected < c.closed);
  assert.equal(sample(root, mixed.filter(l => !l.endsWith('written seq=3'))).coverage, 'incomplete');
  assert.equal(sample(root, mixed.map(l => l.replace('fin seq=4','fin seq=3'))).coverage, 'incomplete');
  assert.equal(sample(root, [...lines.slice(0, 5), lines[4], ...lines.slice(5)]).coverage, 'incomplete');
});

test('legacy B-08 records keep their original field names and index projection', () => {
  const run_id = randomUUID(), index = traceIndex(run_id);
  const add = row => index.add({ run_id, pid: 1, elapsed_us: 0, ...row });
  add({ event: 'running', udpPort: 50301 });
  add({ event: 'rust', observation: 'instance', server_instance_id: instance });
  for (const line of lines) {
    const row = parseObservation(line);
    if (row.write_seq) { row.message_seq = row.write_seq; delete row.write_seq; }
    add(projectRecord({ event: 'rust', pid: 1, run_id, at: new Date().toISOString(), elapsed_us: 0, ...row }));
  }
  add({ event: 'closed', expected: true });
  const summary = index.finish();
  assert.equal(summary.coverage, 'complete');
  assert.deepEqual(summary.connections[0].requests[0], {
    command_id: command, result: 'passed', decode: 7, queued: 8, written: 9, message_seq: 1, code: 'HelloAck',
  });
});
