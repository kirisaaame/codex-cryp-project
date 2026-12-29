import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditRooms } from './a-acceptance/s7-pair.mjs';

const commit = 'a'.repeat(40);
const id = i => 'B17-' + String(i).padStart(20, '0');
function fixture(format = 'paired') {
  const candidate = { commit, dirty: false };
  const results = ('trusted cert_untrusted cert_hostname expired future unreachable recovered corrupt mismatch ' +
    'switch abnormal ordinary duplicate forged rules control').split(' ').map((stage, i) => ({ stage, alias: id(i) }));
  results[9].interrupted = id(16);
  const suite = { candidate, defaultRoomAlias: id(17), controlAlias: id(15), results };
  const reports = {};
  for (const [index, label, n, entries] of [[17, 'default_room', 2, 4], [15, 'control', 2, 4], [11, 'ordinary', 1, 0]]) {
    const alias = id(index);
    const shutdown = { rooms: 1, connections: n };
    const resources = { format, init: { rooms: 0 }, shutdown, reclaimed: null };
    if (format === 'paired') {
      Object.assign(shutdown, { bindings: n, cache_entries: entries, ai_tasks: 0 });
      resources.reclaimed = { rooms: 0, bindings: 0, cache_entries: 0, ai_tasks: 0 };
    }
    reports[alias] = { alias, label, candidate, data: { resources }, ...(index === 17 ?
      { suite: id(15), elapsed_ms: 3000 } :
      { lifecycle: { alias, published: true, stopped: true, forced: false, exit: 0, expected: true } }) };
  }
  const audit = () => auditRooms(commit, format, id(17), (alias, name) =>
    name === 'suite' && alias === id(15) ? suite : reports[alias]);
  return { audit, suite, normal: reports[id(17)], control: reports[id(15)], probe: reports[id(11)] };
}

test('S7 distinguishes both player rooms from the third probe and never infers legacy recovery', () => {
  assert.deepEqual(fixture().audit(), {
    normal: id(17), control: id(15), probe: id(11), format: 'paired', recoveryChecked: true, exitMs: 3000,
  });
  assert.equal(fixture('legacy').audit().recoveryChecked, false);
});

test('S7 rejects mixed, incomplete and incorrectly attributed archives', () => {
  for (const change of [
    x => { x.control.candidate = { commit, dirty: true }; },
    x => { x.suite.defaultRoomAlias = id(11); },
    x => { x.suite.results[9].interrupted = id(17); },
    x => { x.suite.results.pop(); },
    x => { x.control.lifecycle.forced = true; },
    x => { x.normal.elapsed_ms++; },
    x => { x.probe.label = 'control'; },
    x => { x.probe.data.resources.shutdown.cache_entries = 4; },
    x => { x.control.data.resources.reclaimed.rooms = 1; },
    x => { delete x.normal.data.resources.reclaimed; },
    x => { x.normal.suite = '../outside'; },
  ]) {
    const x = fixture();
    change(x);
    assert.throws(x.audit);
  }
});
