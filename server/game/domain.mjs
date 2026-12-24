import { randomUUID, randomInt } from 'node:crypto';
import { CARDS, RULESET } from '../../shared/cards.mjs';

export class RuleError extends Error { constructor(code) { super(code); this.code = code; } }
export const ensure = (condition, code) => { if (!condition) throw new RuleError(code); };
// 03 §1：round 取值 1..1,000,000，达到上限则中止并提示新局，不允许进入第 1,000,001 回合。
export const MAX_ROUND = 1000000;
export function shuffle(cards, random = n => randomInt(n)) {
  const copy = [...cards];
  for (let i = copy.length - 1; i > 0; i--) { const j = random(i + 1); [copy[i], copy[j]] = [copy[j], copy[i]]; }
  return copy;
}
function deck(uuid = randomUUID) {
  return Object.entries(CARDS).flatMap(([definition_id, def]) => Array.from({ length: def.copies }, () => ({ card_instance_id: uuid(), definition_id })));
}
export function addLog(room, command, kind, actor = null, target = null, card = null, amount = null, uuid = randomUUID) {
  room.log.push({ event_id: uuid(), trace_id: command.command_id, revision: room.revision + 1, kind, actor_id: actor, target_id: target, card_definition_id: card, amount });
  room.log = room.log.slice(-50);
}
export function beginRound(room, command, random, uuid = randomUUID) {
  for (const p of room.players) {
    p.block = 0;
    p.energy = p.hp > 0 ? 3 : 0;
    p.ended_turn = p.hp === 0;
    if (!p.hp) continue;
    while (p.hand.length < 5) {
      if (!p.draw.length) { p.draw = shuffle(p.discard, random); p.discard = []; }
      const card = p.draw.pop();
      if (!card) break;
      p.hand.push(card);
    }
  }
  addLog(room, command, 'round_started', null, null, null, null, uuid);
}
export function startBattle(room, command, random, uuid = randomUUID) {
  room.battle_id = uuid(); room.round = 1; room.phase = 'PlayerPhase'; room.log = [];
  room.enemy = { entity_id: uuid(), definition_id: 'training_guard', hp: 60, max_hp: 60, block: 0, intent_damage: 6 };
  for (const p of room.players) Object.assign(p, { hp: 40, max_hp: 40, energy: 3, block: 0, ended_turn: false, draw: shuffle(deck(uuid), random), hand: [], discard: [] });
  beginRound(room, command, random, uuid);
}
function damage(target, amount) {
  const absorbed = Math.min(target.block, amount);
  target.block -= absorbed; target.hp = Math.max(0, target.hp - (amount - absorbed));
}

// Computes on a clone. Callers commit only after all rules pass; never awaits I/O.
export function applyBattle(room, playerId, command, random, uuid = randomUUID) {
  const next = structuredClone(room);
  ensure(next.phase === 'PlayerPhase', 'INVALID_PHASE');
  ensure(command.round === next.round, 'ROUND_MISMATCH');
  const p = next.players.find(x => x.player_id === playerId);
  ensure(p?.hp > 0, 'PLAYER_DEAD'); ensure(!p.ended_turn, 'ALREADY_ENDED');
  if (command.type === 'PlayCard') {
    const index = p.hand.findIndex(c => c.card_instance_id === command.payload.card_instance_id);
    ensure(index >= 0, 'CARD_NOT_OWNED');
    const card = p.hand[index], def = CARDS[card.definition_id], target = command.payload.target;
    let receiver;
    if (def.kind === 'attack') {
      ensure(target.kind === 'enemy' && target.entity_id === next.enemy.entity_id && next.enemy.hp > 0, 'INVALID_TARGET'); receiver = next.enemy;
    } else if (def.kind === 'guard') {
      ensure(target.kind === 'self' && target.entity_id === playerId, 'INVALID_TARGET'); receiver = p;
    } else {
      ensure(target.kind === 'self' || target.kind === 'player', 'INVALID_TARGET');
      receiver = next.players.find(x => x.player_id === target.entity_id);
      ensure(receiver?.hp > 0 && (target.kind !== 'self' || target.entity_id === playerId), 'INVALID_TARGET');
    }
    ensure(p.energy >= def.cost, 'INSUFFICIENT_ENERGY');
    p.energy -= def.cost; p.discard.push(...p.hand.splice(index, 1));
    addLog(next, command, 'card_played', playerId, target.entity_id, card.definition_id, null, uuid);
    if (def.kind === 'attack') damage(receiver, def.amount);
    if (def.kind === 'guard') receiver.block = Math.min(999, receiver.block + def.amount);
    if (def.kind === 'heal') receiver.hp = Math.min(receiver.max_hp, receiver.hp + def.amount);
    addLog(next, command, def.kind === 'attack' ? 'damage' : def.kind === 'guard' ? 'block' : 'heal', playerId, target.entity_id, card.definition_id, def.amount, uuid);
    if (!next.enemy.hp) { next.phase = 'Victory'; addLog(next, command, 'victory', null, null, null, null, uuid); }
  } else {
    p.ended_turn = true; addLog(next, command, 'end_turn', playerId, null, null, null, uuid);
    if (next.players.every(x => x.ended_turn || !x.hp)) {
      for (const x of next.players) {
        x.discard.push(...x.hand); x.hand = [];
        if (!x.hp) continue;
        damage(x, 6); addLog(next, command, 'enemy_action', next.enemy.entity_id, x.player_id, null, 6, uuid);
        if (!x.hp) { x.energy = 0; x.ended_turn = true; }
      }
      if (next.players.every(x => !x.hp)) { next.phase = 'Defeat'; addLog(next, command, 'defeat', null, null, null, null, uuid); }
      else if (next.round >= MAX_ROUND) { next.phase = 'Aborted'; addLog(next, command, 'aborted', null, null, null, null, uuid); }
      else { next.round++; beginRound(next, command, random, uuid); }
    }
  }
  return next;
}

export function snapshot(room, viewer) {
  const active = room.battle_id !== null;
  const self = room.players.find(x => x.player_id === viewer);
  return {
    room_id: room.room_id, revision: room.revision, lobby_generation: room.lobby_generation,
    host_player_id: room.host_player_id, viewer_player_id: viewer,
    scenario: room.scenario, experiment_run_id: room.experiment_run_id, ruleset_version: RULESET,
    phase: room.phase, battle_id: room.battle_id, round: room.round,
    players: room.players.map(p => ({ player_id: p.player_id, seat: p.seat, display_name: p.display_name,
      ready: p.ready, connected: p.connected,
      hp: active ? p.hp : 0, max_hp: active ? p.max_hp : 0, energy: active ? p.energy : 0,
      block: active ? p.block : 0, ended_turn: active ? p.ended_turn : false,
      draw_count: active ? p.draw.length : 0, hand_count: active ? p.hand.length : 0, discard_count: active ? p.discard.length : 0 })),
    self_hand: active ? structuredClone(self?.hand ?? []) : [], enemy: active ? structuredClone(room.enemy) : null,
    public_log: active ? structuredClone(room.log) : [],
  };
}
