import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matches } from '../protocol/schema.mjs';
import { replayTrace } from '../web/transport/trace.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const samples = read('./fixtures/b04-traces.json');
const schema = read('../protocol/server-message.schema.json');

test('four portable B-04 samples replay offline with only public runtime observations', () => {
  assert.deepEqual(samples.map(s => s.scenario).sort(),
    ['certificate_failure', 'duplicate_request', 'forged_value', 'normal']);
  const ids = new Set();
  for (const { connection, commands, scenario, before, after } of samples) {
    assert.equal(before, after);
    assert.equal(connection.connection_trace_id, connection.trace_id);
    const replayed = [];
    for (const record of [connection, ...commands]) {
      assert.equal(record.connection_trace_id, connection.trace_id);
      assert.equal(record.connection_id, connection.connection_id);
      const steps = [];
      replayTrace(record, step => {
        steps.push(step);
        if (step.state) {
          assert.equal(step.source, 'client_runtime');
          return;
        }
        assert.equal(step.trace_id, record.trace_id);
        assert.equal(step.command_id, record.command_id);
        assert.equal(step.evidence_ref, null);
        assert.equal(ids.has(step.event_id), false);
        ids.add(step.event_id);
        assert.equal(step.explanation_key, step.node + '.' + step.outcome);
        if (step.source === 'server_runtime') {
          assert.ok(matches(schema.$defs.teaching_event, step, schema));
        } else {
          assert.equal(step.source, 'client_runtime');
          assert.ok(['serialize', 'transport_send', 'receipt'].includes(step.node));
        }
      });
      assert.deepEqual(steps, record.steps);
      replayed.push(...steps);
    }
    const count = node => replayed.filter(step => step.node === node).length;
    assert.equal(count('state_commit'), ['normal', 'duplicate_request'].includes(scenario) ? 1 : 0);
    if (scenario === 'certificate_failure') {
      assert.equal(connection.steps.at(-1).cause, 'undetermined');
      assert.equal(count('transport_send'), 0);
    } else if (scenario === 'forged_value') {
      assert.equal(replayed.find(e => e.node === 'decode').code, 'UNKNOWN_FIELD');
    } else if (scenario === 'duplicate_request') {
      const [first, retry] = commands;
      assert.equal(first.command_id, retry.command_id);
      assert.notEqual(first.attempt_id, retry.attempt_id);
      assert.equal(first.revision, retry.revision);
      assert.equal(retry.result, 'duplicate');
    }
  }
});
