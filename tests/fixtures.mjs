import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import Ajv from 'ajv/dist/2020.js';
import { GameService } from '../server/room/game.mjs';

export const load = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
export const serverSchema = load('../protocol/server-message.schema.json');
export const validateServer = new Ajv({ strict: false, allErrors: true }).compile(serverSchema);

// 固定种子 LCG：仅供测试注入，保证同一 seed 产生同一洗牌顺序
export function seededRandom(seed = 20260101) {
  let state = seed >>> 0;
  return n => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
}

// 固定种子 UUID v4：让房间、玩家、战斗与卡牌实例在同一 seed 下完全可复现，
// 从而固定状态与双方快照必须来自同一初始局面，可直接逐字段比对而不掩码。
export function seededUuid(seed = 20260101) {
  let state = (seed ^ 0x9e3779b9) >>> 0;
  return () => {
    let hex = '';
    for (let i = 0; i < 4; i++) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; hex += state.toString(16).padStart(8, '0'); }
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${'89ab'[parseInt(hex[16], 16) & 3]}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
}

export function fixture({ seed = 20260101, ...options } = {}) {
  const game = new GameService({ botDelay: 1, rate: 100000, random: seededRandom(seed), uuid: seededUuid(seed), ...options });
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
  const player = c => room().players.find(x => x.player_id === c.playerId);
  const arrange = (c, type = 'spark_strike') => {
    const target = player(c);
    const cards = [...target.hand, ...target.draw, ...target.discard];
    const card = cards.find(x => x.definition_id === type);
    target.hand = [card, ...cards.filter(x => x !== card).slice(0, 4)];
    target.draw = cards.filter(x => !target.hand.includes(x)); target.discard = []; return card;
  };
  const play = (c, card, overrides = {}) => send(c, 'PlayCard', { card_instance_id: card.card_instance_id, target: { kind: 'enemy', entity_id: room().enemy.entity_id } }, overrides);
  return { game, a, b, send, room, player, arrange, play, start, client };
}
