import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CARDS } from '../shared/cards.mjs';
import { beginRound, MAX_ROUND } from '../server/game/domain.mjs';
import { fixture, seededRandom } from './fixtures.mjs';

const handOf = (f, c) => f.player(c).hand;

test('TC-D01 正常出牌：revision 恰增 1、牌从手牌进入弃牌堆', () => {
  const f = fixture(), card = f.arrange(f.a), before = f.room().revision;
  const { reply } = f.play(f.a, card);
  assert.equal(reply.payload.status, 'applied');
  assert.equal(f.room().revision, before + 1);
  assert.equal(f.room().enemy.hp, 54); assert.equal(f.player(f.a).energy, 2);
  assert.equal(handOf(f, f.a).some(c => c.card_instance_id === card.card_instance_id), false);
  assert.equal(f.player(f.a).discard.at(-1).card_instance_id, card.card_instance_id);
  f.game.close();
});

test('TC-D02 牌效边界：格挡上限 999、满血治疗仍扣能量、伤害先由格挡吸收', () => {
  const f = fixture(), guard = f.arrange(f.a, 'iron_guard');
  f.player(f.a).block = 995;
  f.send(f.a, 'PlayCard', { card_instance_id: guard.card_instance_id, target: { kind: 'self', entity_id: f.a.playerId } });
  assert.equal(f.player(f.a).block, 999);

  const heal = f.arrange(f.b, 'field_mend');
  f.player(f.b).hp = 40;
  f.send(f.b, 'PlayCard', { card_instance_id: heal.card_instance_id, target: { kind: 'self', entity_id: f.b.playerId } });
  assert.equal(f.player(f.b).hp, 40); assert.equal(f.player(f.b).energy, 2);
  assert.equal(f.player(f.b).discard.some(c => c.card_instance_id === heal.card_instance_id), true);
  f.game.close();
});

test('TC-D02b 伤害先由格挡吸收，溢出部分才扣生命', () => {
  const f = fixture();
  f.player(f.a).block = 5;
  f.send(f.a, 'EndTurn'); f.send(f.b, 'EndTurn');
  assert.equal(f.player(f.a).hp, 39); assert.equal(f.player(f.b).hp, 34);
  f.game.close();
});

test('TC-D03 非法能量：拒绝且状态与 revision 不变', () => {
  const f = fixture(), card = f.arrange(f.a);
  f.player(f.a).energy = 0; const before = structuredClone(f.room());
  const { reply } = f.play(f.a, card);
  assert.equal(reply.payload.code, 'INSUFFICIENT_ENERGY');
  assert.deepEqual(f.room(), before); f.game.close();
});

test('TC-D05 非法目标：治疗阵亡者、目标不存在、铁壁指向敌人均拒绝', () => {
  const f = fixture(), heal = f.arrange(f.a, 'field_mend');
  Object.assign(f.player(f.b), { hp: 0, energy: 0, ended_turn: true });
  let before = structuredClone(f.room());
  assert.equal(f.send(f.a, 'PlayCard', { card_instance_id: heal.card_instance_id, target: { kind: 'player', entity_id: f.b.playerId } }).reply.payload.code, 'INVALID_TARGET');
  assert.deepEqual(f.room(), before);
  assert.equal(f.send(f.a, 'PlayCard', { card_instance_id: heal.card_instance_id, target: { kind: 'player', entity_id: randomUUID() } }).reply.payload.code, 'INVALID_TARGET');
  const guard = f.arrange(f.a, 'iron_guard'); before = structuredClone(f.room());
  assert.equal(f.send(f.a, 'PlayCard', { card_instance_id: guard.card_instance_id, target: { kind: 'enemy', entity_id: f.room().enemy.entity_id } }).reply.payload.code, 'INVALID_TARGET');
  assert.deepEqual(f.room(), before); f.game.close();
});

test('TC-D06 双人结束回合：敌方结算后各抽至 5 张', () => {
  const f = fixture(); f.send(f.a, 'EndTurn'); f.send(f.b, 'EndTurn');
  for (const p of f.room().players) assert.equal(p.hand.length, 5);
  assert.equal(f.room().round, 2);
  for (const p of f.room().players) { assert.equal(p.energy, 3); assert.equal(p.block, 0); }
  f.game.close();
});

test('TC-D07 非法回合：已结束玩家不能出牌，旧回合新请求拒绝', () => {
  const f = fixture(), card = f.arrange(f.a);
  f.send(f.a, 'EndTurn');
  let before = structuredClone(f.room());
  assert.equal(f.play(f.a, card).reply.payload.code, 'ALREADY_ENDED');
  assert.deepEqual(f.room(), before);
  const other = f.arrange(f.b);
  before = structuredClone(f.room());
  assert.equal(f.play(f.b, other, { round: f.room().round + 1 }).reply.payload.code, 'ROUND_MISMATCH');
  assert.deepEqual(f.room(), before); f.game.close();
});

test('TC-D08 终局封闭：胜利后继续出牌被拒绝', () => {
  const f = fixture(), card = f.arrange(f.a);
  f.room().enemy.hp = 6;
  assert.equal(f.play(f.a, card).reply.payload.status, 'applied');
  assert.equal(f.room().phase, 'Victory');
  const extra = f.arrange(f.b), before = structuredClone(f.room());
  assert.equal(f.play(f.b, extra).reply.payload.code, 'INVALID_PHASE');
  assert.deepEqual(f.room(), before); f.game.close();
});

test('TC-D09 阵亡参与者：队友可继续行动，阵亡者不能出牌也不能被治疗', () => {
  const f = fixture(), card = f.arrange(f.a);
  Object.assign(f.player(f.b), { hp: 0, energy: 0, ended_turn: true });
  assert.equal(f.play(f.a, card).reply.payload.status, 'applied');
  assert.equal(f.play(f.b, f.arrange(f.b)).reply.payload.code, 'PLAYER_DEAD');
  const heal = f.arrange(f.a, 'field_mend');
  f.send(f.a, 'PlayCard', { card_instance_id: heal.card_instance_id, target: { kind: 'player', entity_id: f.b.playerId } });
  assert.equal(f.a.messages.at(-1).payload.code, 'INVALID_TARGET');
  f.send(f.a, 'EndTurn');
  assert.equal(f.player(f.a).hp, 34); assert.equal(f.player(f.b).hp, 0); assert.equal(f.room().round, 2);
  f.game.close();
});

test('TC-D10 牌堆守恒：抽牌堆不足时洗回弃牌堆，实例不重不丢', () => {
  const f = fixture({ seed: 7 }), p = f.player(f.a);
  const all = [...p.hand, ...p.draw, ...p.discard], kept = all[0];
  p.hand = []; p.draw = [kept]; p.discard = all.slice(1);
  beginRound(f.room(), { command_id: randomUUID() }, seededRandom(11));
  const after = [...p.hand, ...p.draw, ...p.discard];
  assert.equal(p.hand.length, 5); assert.equal(after.length, 9);
  assert.equal(new Set(after.map(c => c.card_instance_id)).size, 9);
  f.game.close();
});

test('TC-D11 重置：回 Waiting、ready 清零、大厅代数递增、revision 递增', () => {
  const f = fixture(), card = f.arrange(f.a), revision = f.room().revision, generation = f.room().lobby_generation;
  f.room().enemy.hp = 6; f.play(f.a, card);
  assert.equal(f.send(f.a, 'RestartBattle').reply.payload.status, 'applied');
  const room = f.room();
  assert.equal(room.phase, 'Waiting'); assert.equal(room.battle_id, null);
  assert.equal(room.lobby_generation, generation + 1); assert.ok(room.revision > revision);
  for (const p of room.players) assert.equal(p.ready, false);
  f.game.close();
});

test('TC-D12 非法管理：非房主、未双准备、战斗中重置分别拒绝', () => {
  const f = fixture(), card = f.arrange(f.a);
  f.room().enemy.hp = 6; f.play(f.a, card);
  let before = structuredClone(f.room());
  assert.equal(f.send(f.b, 'RestartBattle').reply.payload.code, 'NOT_HOST');
  assert.deepEqual(f.room(), before);
  f.send(f.a, 'RestartBattle');
  before = structuredClone(f.room());
  assert.equal(f.send(f.a, 'StartBattle', { lobby_generation: f.room().lobby_generation }).reply.payload.code, 'NOT_READY');
  assert.deepEqual(f.room(), before); f.game.close();
  const g = fixture();
  assert.equal(g.send(g.a, 'RestartBattle').reply.payload.code, 'INVALID_PHASE'); g.game.close();
});

test('TC-D13 固定种子随机序列保持不变量', () => {
  const f = fixture({ seed: 42 }), rnd = seededRandom(99);
  let revision = f.room().revision;
  for (let i = 0; i < 60; i++) {
    const room = f.room(), actor = rnd(2) ? f.b : f.a;
    const p = room.players.find(x => x.player_id === actor.playerId);
    const card = p.hand[rnd(p.hand.length) || 0];
    if (card && rnd(4) !== 0) {
      const kind = CARDS[card.definition_id].kind;
      const target = kind === 'attack' ? { kind: 'enemy', entity_id: room.enemy.entity_id } : { kind: 'self', entity_id: p.player_id };
      f.send(actor, 'PlayCard', { card_instance_id: card.card_instance_id, target });
    } else f.send(actor, 'EndTurn');
    const now = f.room();
    assert.ok(now.revision >= revision, `revision 回退于第 ${i} 步`); revision = now.revision;
    for (const x of now.players) {
      const all = [...x.hand, ...x.draw, ...x.discard];
      assert.equal(all.length, 9, `第 ${i} 步牌数`);
      assert.equal(new Set(all.map(c => c.card_instance_id)).size, 9, `第 ${i} 步牌实例重复`);
      assert.ok(x.hp >= 0 && x.hp <= x.max_hp, `第 ${i} 步生命越界`);
      assert.ok(x.energy >= 0 && x.energy <= 3, `第 ${i} 步能量越界`);
      assert.ok(x.block >= 0 && x.block <= 999, `第 ${i} 步格挡越界`);
    }
    if (['Victory', 'Defeat', 'Aborted'].includes(now.phase)) break;
  }
  f.game.close();
});

test('TC-D14 回合上限：第 1,000,000 回合结束后中止，不产生第 1,000,001 回合', () => {
  const f = fixture();
  f.room().round = MAX_ROUND - 1;
  f.send(f.a, 'EndTurn'); f.send(f.b, 'EndTurn');
  assert.equal(f.room().round, MAX_ROUND);
  assert.equal(f.room().phase, 'PlayerPhase');
  for (const p of f.room().players) { assert.equal(p.energy, 3); assert.equal(p.hand.length, 5); }

  const revision = f.room().revision;
  f.send(f.a, 'EndTurn');
  const last = f.send(f.b, 'EndTurn');
  const room = f.room();
  assert.equal(last.reply.payload.status, 'applied');
  assert.equal(room.round, MAX_ROUND);
  assert.equal(room.phase, 'Aborted');
  assert.equal(room.log.at(-1).kind, 'aborted');
  assert.equal(room.revision, revision + 2);
  assert.equal(f.send(f.a, 'EndTurn').reply.payload.code, 'INVALID_PHASE');
  f.game.close();
});

test('P0 固定种子：同一 seed 两次开局牌序一致，不同 seed 不同', () => {
  const hand = f => [...f.player(f.a).hand, ...f.player(f.a).draw, ...f.player(f.a).discard].map(c => c.definition_id);
  const one = fixture({ seed: 2024 }), two = fixture({ seed: 2024 }), three = fixture({ seed: 2025 });
  const baseline = hand(one);
  assert.deepEqual(hand(two), baseline);
  assert.notDeepEqual(hand(three), baseline);
  for (const g of [one, two, three]) g.game.close();
});
