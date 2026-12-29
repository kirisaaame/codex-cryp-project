import assert from 'node:assert/strict';
import test from 'node:test';
import { shutdownSteps } from './s6/correlate.mjs';

test('C3 observations isolate the selected session and suppress raw pipe fields', () => {
  const steps = shutdownSteps([
    'session_phase=4 waiting_join', 'session=4 event=written seq=2',
    'session_phase=1 input_eof', 'session=1 event=fin seq=2',
    'session_phase=4 drain_limit', 'session_phase=0 input_reset',
    'session_phase=4 fin_pending extra', 'session_phase=0 stop_ready',
    'session_phase=4 unjoined_stop', 'session_phase=4 fin_pending',
    'session=4 event=fin seq=2', 'session=4 event=disconnected',
    'session=4 event=udp port=1234 peer=private', 'session=4 event=closed',
  ], 4);
  assert.deepEqual(steps, ['waiting_join', 'written', 'stop_ready', 'unjoined_stop',
    'fin_pending', 'fin', 'disconnected', 'udp', 'closed']);
});

test('drain cancellation is distinct from acknowledged FIN and normal close', () => {
  assert.deepEqual(shutdownSteps([
    'session_phase=1 waiting_output', 'session_phase=0 drain_start',
    'session_phase=0 drain_limit', 'session=1 event=disconnected',
    'session=2 event=udp', 'session=2 event=closed',
  ], 1), ['waiting_output', 'drain_start', 'drain_limit', 'disconnected']);
});
