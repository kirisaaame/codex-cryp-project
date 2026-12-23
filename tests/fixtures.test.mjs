import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STATES, VERDICTS, buildState, buildSnapshots, buildEvents, runVerdict } from './scenarios.mjs';

const load = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));

test('fixtures/F-*.json 固定状态与当前规则集一致', () => {
  for (const id of Object.keys(STATES)) {
    const file = load(id);
    assert.equal(file.ruleset, 'coop-demo-v1');
    assert.deepEqual(buildState(id), file.state, id);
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

test('fixtures/snapshots.json 与 F-NORMAL 同源：房间/玩家/战斗/卡牌实例 ID 完全一致', () => {
  const state = load('F-NORMAL').state, stored = load('snapshots');
  const playerIds = state.players.map(p => p.player_id);
  for (const view of [stored.viewer_a, stored.viewer_b]) {
    assert.equal(view.room_id, state.room_id);
    assert.equal(view.battle_id, state.battle_id);
    assert.deepEqual(view.players.map(p => p.player_id), playerIds);
    assert.deepEqual(view.enemy, state.enemy);
  }
  const handIds = state.players.map(p => p.hand.map(c => c.card_instance_id));
  assert.deepEqual(stored.viewer_a.self_hand.map(c => c.card_instance_id), handIds[0]);
  assert.deepEqual(stored.viewer_b.self_hand.map(c => c.card_instance_id), handIds[1]);
});

test('fixtures/snapshots.json 双方视角投影一致且不含队友手牌', () => {
  const stored = load('snapshots'), fresh = buildSnapshots();
  assert.deepEqual(fresh, stored);
  const idsA = new Set(fresh.viewer_a.self_hand.map(c => c.card_instance_id));
  assert.equal(fresh.viewer_b.self_hand.some(c => idsA.has(c.card_instance_id)), false);
  assert.equal(fresh.viewer_a.players.some(p => 'hand' in p), false);
});

test('fixtures/events.json 出牌轨迹节点顺序与当前实现一致', () => {
  const stored = load('events'), fresh = buildEvents();
  assert.deepEqual(fresh.events.map(e => e.node), ['decode', 'authorize', 'dedup', 'rule_check', 'state_commit']);
  assert.deepEqual(fresh, stored);
});
