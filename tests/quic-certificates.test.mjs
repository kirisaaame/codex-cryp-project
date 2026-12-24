import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyFailure, countMessages, negotiated, startupReason } from '../prototypes/quic-echo/certificate-evidence.mjs';

const failure = { outcome: 'WebTransportError', stages: [] };
const rejected = [
  'session=1 event=incoming port=4436 peer=127.0.0.1:50001',
  negotiated + 'false', 'session=1 event=error', 'session=1 event=closed',
];

test('S2 startup failures require the exact server diagnostic before ready', () => {
  const invalid = 'event=startup_error reason=invalid_pem';
  assert.equal(startupReason('corrupt', 1, [invalid]), 'invalid_pem');
  assert.equal(startupReason('mismatch', 1, [invalid]), 'undetermined');
  assert.equal(startupReason('corrupt', 1, []), 'undetermined');
  assert.equal(startupReason('corrupt', 0, [invalid]), 'undetermined');
  assert.equal(startupReason('corrupt', 1, ['event=ready url=https://localhost:4433/game', invalid]), 'undetermined');
});

test('S2 requires a single failed handshake and a matching independent diagnosis', () => {
  const classify = (lines, code = 10) => classifyFailure('expired', failure, lines, code);
  assert.equal(classify(rejected), 'handshake_failure');
  assert.equal(classify(rejected, 9), 'undetermined');
  assert.equal(classify([]), 'undetermined');
  assert.equal(classify(rejected.slice(1)), 'undetermined');
  assert.equal(classify([...rejected, ...rejected]), 'undetermined');
  assert.equal(classify(rejected.map(l => l.replace('session=1 event=error', 'session=2 event=error'))), 'undetermined');
  assert.equal(classify([...rejected, 'session=1 event=rejected field=origin']), 'undetermined');
  assert.equal(classifyFailure('expired', { ...failure, stages: ['ready'] }, rejected, 10), 'undetermined');
});

test('S2 timeouts never count as certificate rejection', () => {
  assert.equal(classifyFailure('expired', { stages: [], outcome: 'timeout' }, rejected, 10), 'network_timeout');
  assert.equal(classifyFailure('expired', failure, ['session=1 event=timeout'], 10), 'network_timeout');
  assert.equal(classifyFailure('offline', failure, []), 'undetermined');
});

test('S2 reports actual message counts and rejects any application traffic on a failed endpoint', () => {
  const traffic = ['accepted alpn=h3', 'stream early=false', 'received id=1', 'sent id=1']
    .map(event => 'session=1 event=' + event);
  assert.deepEqual(countMessages([...traffic, traffic[2]]), { accepted: 1, streams: 1, processed: 2, sent: 1 });
  for (const line of traffic) {
    assert.equal(classifyFailure('expired', failure, [...rejected, line], 10), 'undetermined');
  }
});
