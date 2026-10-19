import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import Ajv from 'ajv/dist/2020.js';
import { GameService } from '../server/game.mjs';
import { decode, parseStrict } from '../server/protocol.mjs';
import { applyBattle, snapshot } from '../server/domain.mjs';
import { matches } from '../public/schema.mjs';

const load = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const serverSchema = load('../../docs/protocol/server-message.schema.json');
const validateServer = new Ajv({ strict: false, allErrors: true }).compile(serverSchema);
function fixture(options = {}) {
  const game = new GameService({ botDelay: 1, rate: 100000, ...options });
  const client = () => {
    const messages = [];
    const c = game.register(msg => { assert.equal(validateServer(msg), true, JSON.stringify(validateServer.errors)); messages.push(msg); });
    c.messages = messages;
    game.receive(c, JSON.stringify({ ...game.command(c, 'Hello', { client_version: 'test' }), server_instance_id: null }));
    return c;
  };
  const a = client(), b = client();
  const send = (c, type, payload = {}, overrides = {}) => { const m = { ...game.command(c, type, payload), ...overrides }; game.receive(c, JSON.stringify(m)); return { command: m, reply: c.messages.at(-1) }; };
  send(a, 'JoinRoom', { mode: 'create', target_room_id: null, display_name: '甲', experiment_run_id: null });
  send(b, 'JoinRoom', { mode: 'join', target_room_id: a.roomId, display_name: '乙', experiment_run_id: null });
  send(a, 'SetReady', { ready: true, lobby_generation: 1 }); send(b, 'SetReady', { ready: true, lobby_generation: 1 });
  const start = send(a, 'StartBattle', { lobby_generation: 1 });
  const room = () => game.rooms.get(a.roomId);
  const arrange = (c, type = 'spark_strike') => {
    const player = room().players.find(x => x.player_id === c.playerId);
    const cards = [...player.hand, ...player.draw, ...player.discard];
    const card = cards.find(x => x.definition_id === type);
    player.hand = [card, ...cards.filter(x => x !== card).slice(0, 4)];
    player.draw = cards.filter(x => !player.hand.includes(x)); player.discard = []; return card;
  };
  const play = (c, card, overrides = {}) => send(c, 'PlayCard', { card_instance_id: card.card_instance_id, target: { kind: 'enemy', entity_id: room().enemy.entity_id } }, overrides);
  return { game, a, b, send, room, arrange, play, start, client };
}

test('all documented request fixtures and browser response validator match JSON contracts', () => {
  for (const c of load('../../docs/protocol/examples.json').examples) assert.equal(!decode(JSON.stringify(c.message)).error, c.expected_schema_valid, c.name);
  for (const c of load('../../docs/protocol/server-examples.json').examples) assert.equal(matches(serverSchema, c.message), c.expected_schema_valid, c.name);
  const invalid = load('../../docs/protocol/server-examples.json').examples[3].message;
  invalid.payload.snapshot.players[0].hp = 9999; assert.equal(matches(serverSchema, invalid), false);
  invalid.payload.snapshot.players[0].hp = 40; invalid.payload.secret_key = 'must-not-accept'; assert.equal(matches(serverSchema, invalid), false);
});
test('strict parser rejects duplicate and escaped duplicate keys and depth overflow', () => {
  assert.throws(() => parseStrict('{"a":1,"a":2}'));
  assert.throws(() => parseStrict('{"a":1,"\\u0061":2}'));
  assert.throws(() => parseStrict('['.repeat(17) + '0' + ']'.repeat(17)));
  assert.deepEqual(parseStrict('{"a":{"a":2},"b":["quote\\\"{",2]}'), { a: { a: 2 }, b: ['quote"{', 2] });
});
test('legal attack changes state once; reordered same content duplicates; changed content conflicts', () => {
  const f = fixture(), card = f.arrange(f.a);
  const first = f.play(f.a, card), after = structuredClone(f.room());
  assert.equal(first.reply.payload.status, 'applied'); assert.equal(after.enemy.hp, 54); assert.equal(after.players[0].energy, 2);
  const reordered = Object.fromEntries(Object.entries(first.command).reverse());
  f.game.receive(f.a, JSON.stringify(reordered));
  assert.equal(f.a.messages.at(-1).payload.status, 'duplicate'); assert.deepEqual(f.room(), after);
  const altered = structuredClone(first.command); altered.payload.target.entity_id = randomUUID();
  f.game.receive(f.a, JSON.stringify(altered)); assert.equal(f.a.messages.at(-1).payload.code, 'COMMAND_ID_CONFLICT'); assert.deepEqual(f.room(), after); f.game.close();
});
test('old round repeats preserve original verdict; rejected commands do not become successful', () => {
  const f = fixture(), card = f.arrange(f.a); const first = f.play(f.a, card);
  f.room().round = 2; f.game.receive(f.a, JSON.stringify(first.command)); assert.equal(f.a.messages.at(-1).payload.status, 'duplicate');
  const card2 = f.arrange(f.a); f.room().players[0].energy = 0;
  const rejected = f.play(f.a, card2); assert.equal(rejected.reply.payload.code, 'INSUFFICIENT_ENERGY');
  f.room().players[0].energy = 3; const before = structuredClone(f.room());
  f.game.receive(f.a, JSON.stringify(rejected.command)); assert.equal(f.a.messages.at(-1).payload.original.status, 'rejected'); assert.deepEqual(f.room(), before); f.game.close();
});
test('three forged numerical fields reject at decode without changing authority state', () => {
  const f = fixture(), card = f.arrange(f.a), before = structuredClone(f.room());
  for (const key of ['damage', 'energy', 'hp']) {
    const m = f.game.command(f.a, 'PlayCard', { card_instance_id: card.card_instance_id, target: { kind: 'enemy', entity_id: f.room().enemy.entity_id }, [key]: 9999 });
    f.game.receive(f.a, JSON.stringify(m)); const reply = f.a.messages.at(-1);
    assert.equal(reply.type, 'ProtocolError'); assert.equal(reply.payload.code, 'UNKNOWN_FIELD'); assert.equal(reply.payload.events[0].node, 'decode'); assert.deepEqual(f.room(), before);
    f.send(f.a, 'SyncState');
  }
  assert.equal(f.play(f.a, card).reply.payload.status, 'applied'); f.game.close();
});
test('permission, card ownership, invalid target and energy failures are atomic', () => {
  const f = fixture(), card = f.arrange(f.b); let before = structuredClone(f.room());
  assert.equal(f.play(f.a, card).reply.payload.code, 'CARD_NOT_OWNED'); assert.deepEqual(f.room(), before);
  const mine = f.arrange(f.a); before = structuredClone(f.room());
  const invalid = f.send(f.a, 'PlayCard', { card_instance_id: mine.card_instance_id, target: { kind: 'player', entity_id: f.b.playerId } });
  assert.equal(invalid.reply.payload.code, 'INVALID_TARGET'); assert.deepEqual(f.room(), before);
  assert.equal(f.play(f.a, mine, { room_id: randomUUID() }).reply.payload.code, 'NOT_ROOM_MEMBER'); assert.deepEqual(f.room(), before); f.game.close();
});
test('guard absorption, healing cap and heavy pulse use server definitions', () => {
  const f = fixture(), guard = f.arrange(f.a, 'iron_guard');
  f.send(f.a, 'PlayCard', { card_instance_id: guard.card_instance_id, target: { kind: 'self', entity_id: f.a.playerId } });
  assert.equal(f.room().players[0].block, 5);
  const heal = f.arrange(f.a, 'field_mend'); f.room().players[1].hp = 39;
  f.send(f.a, 'PlayCard', { card_instance_id: heal.card_instance_id, target: { kind: 'player', entity_id: f.b.playerId } });
  assert.equal(f.room().players[1].hp, 40);
  const pulse = f.arrange(f.b, 'heavy_pulse'); f.play(f.b, pulse); assert.equal(f.room().enemy.hp, 49);
  f.send(f.a, 'EndTurn'); const revision = f.room().revision; f.send(f.b, 'EndTurn');
  assert.equal(f.room().revision, revision + 1); assert.equal(f.room().players[0].hp, 39); assert.equal(f.room().players[1].hp, 34);
  assert.equal(f.room().players[0].block, 0); assert.equal(f.room().players[0].energy, 3); f.game.close();
});
test('single actor ordering prevents two different IDs from playing one card twice', () => {
  const f = fixture(), card = f.arrange(f.a); f.play(f.a, card);
  const second = f.play(f.a, card); assert.equal(second.reply.payload.code, 'CARD_NOT_OWNED'); assert.equal(f.room().enemy.hp, 54); assert.equal(f.room().players[0].energy, 2); f.game.close();
});
test('victory, reset and new battle reject old generation commands', () => {
  const f = fixture(), card = f.arrange(f.a); f.room().enemy.hp = 6;
  const winning = f.play(f.a, card); assert.equal(f.room().phase, 'Victory');
  const reset = f.send(f.a, 'RestartBattle'); assert.equal(f.room().phase, 'Waiting');
  f.game.receive(f.a, JSON.stringify(reset.command)); assert.equal(f.a.messages.at(-1).payload.status, 'duplicate');
  f.game.receive(f.a, JSON.stringify(f.start.command)); assert.equal(f.a.messages.at(-1).payload.code, 'LOBBY_MISMATCH');
  for (const c of [f.a, f.b]) f.send(c, 'SetReady', { ready: true, lobby_generation: 2 });
  f.send(f.a, 'StartBattle', { lobby_generation: 2 }); f.game.receive(f.a, JSON.stringify(winning.command));
  assert.equal(f.a.messages.at(-1).payload.code, 'BATTLE_MISMATCH'); assert.equal(f.room().enemy.hp, 60); f.game.close();
});
test('round progression conserves all 18 cards; total defeat stops new actions', () => {
  const f = fixture();
  for (let i = 0; i < 7; i++) {
    f.send(f.a, 'EndTurn'); f.send(f.b, 'EndTurn');
    for (const p of f.room().players) {
      const all = [...p.hand, ...p.draw, ...p.discard]; assert.equal(all.length, 9); assert.equal(new Set(all.map(c => c.card_instance_id)).size, 9);
      assert.ok(p.hp >= 0 && p.hp <= 40);
    }
  }
  assert.equal(f.room().phase, 'Defeat'); assert.equal(f.send(f.a, 'EndTurn').reply.payload.code, 'INVALID_PHASE'); f.game.close();
});
test('snapshots expose only viewer cards, no draw order, RNG or cached commands', () => {
  const f = fixture(), a = snapshot(f.room(), f.a.playerId), b = snapshot(f.room(), f.b.playerId);
  const privateIds = new Set(a.self_hand.map(c => c.card_instance_id)); assert.equal(b.self_hand.some(c => privateIds.has(c.card_instance_id)), false);
  assert.deepEqual(a.players, b.players); assert.equal(a.players[1].hand, undefined);
  assert.equal(JSON.stringify(a).includes('connection_id'), false); assert.equal(validateServer(f.a.messages.at(-1)), true); f.game.close();
});
test('cache exhaustion keeps old records and permits sync, never evicts applied commands', () => {
  const f = fixture({ budget: 3 }), card = f.arrange(f.a); const first = f.play(f.a, card);
  assert.equal(first.reply.payload.status, 'applied'); const next = f.send(f.a, 'EndTurn'); assert.equal(next.reply.payload.code, 'COMMAND_BUDGET_EXHAUSTED');
  f.game.receive(f.a, JSON.stringify(first.command)); assert.equal(f.a.messages.at(-1).payload.status, 'duplicate'); assert.equal(f.send(f.a, 'SyncState').reply.type, 'StateUpdate'); f.game.close();
});
test('early phase rejections cannot grow a full command cache beyond its budget', () => {
  const f = fixture({ budget: 3 });
  for (let i = 0; i < 10; i++) f.send(f.a, 'SetReady', { ready: true, lobby_generation: 1 });
  const count = [...f.game.records.get(f.a.roomId).keys()].filter(k => k.startsWith(f.a.playerId + ':')).length;
  assert.equal(count, 3); f.game.close();
});
test('disconnect aborts peer game and prevents further state changes', () => {
  const f = fixture(); f.game.disconnect(f.a); assert.equal(f.room().phase, 'Aborted'); const before = structuredClone(f.room());
  f.send(f.b, 'EndTurn'); assert.deepEqual(f.room(), before); assert.equal(f.b.messages.at(-1).payload.code, 'INVALID_PHASE'); f.game.close();
});
test('domain candidate errors cannot partially mutate source room', () => {
  const f = fixture(), card = f.arrange(f.a); const command = f.game.command(f.a, 'PlayCard', { card_instance_id: card.card_instance_id, target: { kind: 'self', entity_id: f.a.playerId } });
  const original = structuredClone(f.room()); assert.throws(() => applyBattle(f.room(), f.a.playerId, command), /INVALID_TARGET/); assert.deepEqual(f.room(), original); f.game.close();
});
