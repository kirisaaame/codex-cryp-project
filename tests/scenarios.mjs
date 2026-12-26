import { fixture } from './fixtures.mjs';
import { snapshot } from '../server/game/domain.mjs';

const cardRef = c => ({ card_instance_id: c.card_instance_id, definition_id: c.definition_id });

// 固定测试数据：字段对应 docs/06 §3 的 F-NORMAL / F-ENEMY / F-WIN / F-LOSE / F-DECK
export const STATES = {
  'F-NORMAL': {
    seed: 20260101,
    description: '两名玩家各 40 HP / 3 能量，敌人 60 HP，round=1；玩家甲手牌固定含一张火花突击',
    apply(f) { f.arrange(f.a, 'spark_strike'); },
  },
  'F-ENEMY': {
    seed: 20260102,
    description: '玩家一格挡 5、玩家二格挡 0，双方均未结束回合，用于验证第二次 EndTurn 的敌方结算',
    apply(f) { f.player(f.a).block = 5; f.player(f.b).block = 0; },
  },
  'F-WIN': {
    seed: 20260103,
    description: '敌人 6 HP，玩家甲手牌含火花突击且能量 3，一击即可胜利',
    apply(f) { f.player(f.a).energy = 3; f.room().enemy.hp = 6; f.arrange(f.a, 'spark_strike'); },
  },
  'F-LOSE': {
    seed: 20260104,
    description: '两名玩家均 1 HP / 0 格挡且未结束回合，敌方阶段后全灭',
    apply(f) { Object.assign(f.player(f.a), { hp: 1, block: 0 }); Object.assign(f.player(f.b), { hp: 1, block: 0 }); },
  },
  'F-DECK': {
    seed: 20260105,
    description: '玩家甲抽牌堆 1 张、手牌 0 张、弃牌堆 8 张，固定 RNG 可重现洗回',
    apply(f) {
      const p = f.player(f.a), all = [...p.hand, ...p.draw, ...p.discard];
      p.hand = []; p.draw = [all[0]]; p.discard = all.slice(1);
    },
  },
};

export const capture = room => ({
  room_id: room.room_id, revision: room.revision, lobby_generation: room.lobby_generation,
  host_player_id: room.host_player_id, scenario: room.scenario, experiment_run_id: room.experiment_run_id,
  phase: room.phase, round: room.round, battle_id: room.battle_id,
  enemy: room.enemy ? { ...room.enemy } : null,
  log: room.log.map(l => ({ ...l })),
  players: room.players.map(p => ({
    player_id: p.player_id, seat: p.seat, display_name: p.display_name, ready: p.ready,
    connected: p.connected, bot: Boolean(p.bot), hp: p.hp, max_hp: p.max_hp, energy: p.energy,
    block: p.block, ended_turn: p.ended_turn,
    hand: p.hand.map(cardRef), hand_count: p.hand.length,
    draw: p.draw.map(cardRef), draw_count: p.draw.length, discard: p.discard.map(cardRef),
  })),
});

// 只记录与 UUID 无关的裁决观测值，保证同一 seed 多次运行可比对
const observe = (f, reply) => {
  const room = f.room();
  return {
    status: reply?.payload?.status ?? null, code: reply?.payload?.code ?? null,
    phase: room.phase, round: room.round, revision: room.revision,
    enemy_hp: room.enemy ? room.enemy.hp : null,
    energy: room.players.map(p => p.energy), hp: room.players.map(p => p.hp),
    hand_counts: room.players.map(p => p.hand.length),
  };
};

export const VERDICTS = [
  {
    id: 'V-01', fixture: 'F-NORMAL', description: '合法火花突击：applied，能量 3→2，敌人 60→54，revision+1，牌进弃牌堆',
    run(f) { const card = f.arrange(f.a, 'spark_strike'); return observe(f, f.play(f.a, card).reply); },
  },
  {
    id: 'V-02', fixture: 'F-NORMAL', description: '同 ID 同内容重发：duplicate，返回原裁决，状态与 revision 不变',
    run(f) {
      const card = f.arrange(f.a), first = f.play(f.a, card);
      f.game.receive(f.a, JSON.stringify(first.command));
      return observe(f, f.a.messages.at(-1));
    },
  },
  {
    id: 'V-03', fixture: 'F-NORMAL', description: '同 ID 改目标：COMMAND_ID_CONFLICT，原记录保留，状态不变',
    run(f) {
      const card = f.arrange(f.a), first = f.play(f.a, card);
      const altered = structuredClone(first.command);
      altered.payload.target.entity_id = f.player(f.b).player_id;
      f.game.receive(f.a, JSON.stringify(altered));
      return observe(f, f.a.messages.at(-1));
    },
  },
  {
    id: 'V-04', fixture: 'F-NORMAL', description: '能量为 0 出 1 费牌：INSUFFICIENT_ENERGY，状态与 revision 不变',
    run(f) { const card = f.arrange(f.a); f.player(f.a).energy = 0; return observe(f, f.play(f.a, card).reply); },
  },
  {
    id: 'V-05', fixture: 'F-NORMAL', description: '铁壁指向敌人：INVALID_TARGET，不扣能量不移动卡牌',
    run(f) {
      const card = f.arrange(f.a, 'iron_guard');
      return observe(f, f.send(f.a, 'PlayCard', { card_instance_id: card.card_instance_id, target: { kind: 'enemy', entity_id: f.room().enemy.entity_id } }).reply);
    },
  },
  {
    id: 'V-06', fixture: 'F-NORMAL', description: '已结束回合后继续出牌：ALREADY_ENDED，状态不变',
    run(f) { const card = f.arrange(f.a); f.send(f.a, 'EndTurn'); return observe(f, f.play(f.a, card).reply); },
  },
  {
    id: 'V-07', fixture: 'F-WIN', description: '敌人 6 HP 一击胜利后继续出牌：INVALID_PHASE，不能进入多余结算',
    run(f) {
      const card = f.arrange(f.a, 'spark_strike');
      f.play(f.a, card);
      return observe(f, f.play(f.b, f.arrange(f.b)).reply);
    },
  },
  {
    id: 'V-08', fixture: 'F-ENEMY', description: '第二次 EndTurn 触发敌方阶段：生命 39/34，格挡清零，能量回 3，round=2，revision 只 +1',
    run(f) { f.send(f.a, 'EndTurn'); return observe(f, f.send(f.b, 'EndTurn').reply); },
  },
  {
    id: 'V-09', fixture: 'F-LOSE', description: '治疗阵亡队友：INVALID_TARGET，阵亡者不能被复活',
    run(f) {
      // BR-04：阵亡即能量 0、结束标记为真，构造必须与领域不变量一致
      Object.assign(f.player(f.b), { hp: 0, energy: 0, ended_turn: true });
      const card = f.arrange(f.a, 'field_mend');
      return observe(f, f.send(f.a, 'PlayCard', { card_instance_id: card.card_instance_id, target: { kind: 'player', entity_id: f.player(f.b).player_id } }).reply);
    },
  },
  {
    id: 'V-10', fixture: 'F-LOSE', description: '双方 1 HP 全部结束回合：Defeat，终局不再进入下一回合',
    run(f) { f.send(f.a, 'EndTurn'); return observe(f, f.send(f.b, 'EndTurn').reply); },
  },
];

export const runVerdict = ({ fixture: name, run }) => {
  const spec = STATES[name], f = fixture({ seed: spec.seed });
  spec.apply(f);
  const observed = run(f);
  f.game.close();
  return observed;
};

export const buildState = id => {
  const spec = STATES[id], f = fixture({ seed: spec.seed });
  spec.apply(f);
  const state = capture(f.room());
  f.game.close();
  return state;
};

// 双方视角快照：本人可见完整手牌，队友只有 hand_count。
// 与 F-NORMAL 的权威状态共用同一 seed 的初始局面；seededUuid 让房间、玩家、
// 战斗与卡牌实例 ID 在两侧完全一致，可直接逐字段比对。
export const buildSnapshots = () => {
  const f = fixture({ seed: STATES['F-NORMAL'].seed });
  STATES['F-NORMAL'].apply(f);
  const data = { fixture: 'F-NORMAL', viewer_a: snapshot(f.room(), f.a.playerId), viewer_b: snapshot(f.room(), f.b.playerId) };
  f.game.close();
  return data;
};

// 一次合法出牌产生的事件轨迹与公开日志，供右栏动画按序播放
export const buildEvents = () => {
  const f = fixture({ seed: STATES['F-NORMAL'].seed });
  STATES['F-NORMAL'].apply(f);
  const card = f.arrange(f.a, 'spark_strike');
  const { reply } = f.play(f.a, card);
  const room = f.room();
  const actorKind = id => (room.enemy && id === room.enemy.entity_id ? 'enemy'
    : room.players.some(p => p.player_id === id) ? 'player' : null);
  const data = {
    fixture: 'F-NORMAL', command_type: 'PlayCard',
    events: (reply.payload.events ?? []).map(e => ({ sequence: e.sequence, node: e.node, outcome: e.outcome, code: e.code, explanation_key: e.explanation_key, source: e.source })),
    public_log: room.log.map(l => ({ revision: l.revision, kind: l.kind, actor_kind: actorKind(l.actor_id), target_kind: actorKind(l.target_id), card_definition_id: l.card_definition_id, amount: l.amount })),
    revision_after: room.revision, enemy_hp_after: room.enemy.hp,
  };
  f.game.close();
  return data;
};
