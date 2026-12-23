import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STATES, VERDICTS, buildState, buildSnapshots, buildEvents, runVerdict } from './scenarios.mjs';

const load = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const mask = value => JSON.parse(JSON.stringify(value).replace(UUID, '<uuid>'));

test('fixtures/F-*.json 固定状态与当前规则集一致', () => {
  for (const id of Object.keys(STATES)) {
    const file = load(id);
    assert.equal(file.ruleset, 'coop-demo-v1');
    assert.deepEqual(mask(buildState(id)), mask(file.state), id);
  }
});

test('fixtures/verdicts.json 预期裁决与当前实现一致', () => {
  const file = load('verdicts');
  assert.equal(file.cases.length, VERDICTS.length);
  file.cases.forEach((stored, index) => {
    assert.equal(stored.id, VERDICTS[index].id);
    assert.deepEqual(runVerdict(VERDICTS[index]), stored.expected, stored.id);
  });
});

test('fixtures/snapshots.json 双方视角投影一致且不含队友手牌', () => {
  const stored = load('snapshots'), fresh = buildSnapshots();
  assert.deepEqual(mask(fresh), mask(stored));
  const idsA = new Set(fresh.viewer_a.self_hand.map(c => c.card_instance_id));
  assert.equal(fresh.viewer_b.self_hand.some(c => idsA.has(c.card_instance_id)), false);
  assert.equal(fresh.viewer_a.players.some(p => 'hand' in p), false);
});

test('fixtures/events.json 出牌轨迹节点顺序与当前实现一致', () => {
  const stored = load('events'), fresh = buildEvents();
  assert.deepEqual(fresh.events.map(e => e.node), ['decode', 'authorize', 'dedup', 'rule_check', 'state_commit']);
  assert.deepEqual(fresh, stored);
});
