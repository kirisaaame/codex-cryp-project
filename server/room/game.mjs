import { randomUUID, randomInt } from 'node:crypto';
import { CARDS, RULESET } from '../../shared/cards.mjs';
import { decode, canonical, uuidPattern, parseStrict } from '../../protocol/request.mjs';
import { ensure, RuleError, startBattle, applyBattle, snapshot, addLog } from '../game/domain.mjs';

const EMPTY = () => ({ hp: 0, max_hp: 0, energy: 0, block: 0, ended_turn: false, draw: [], hand: [], discard: [] });
const SCENARIOS = new Set(['normal', 'duplicate_request', 'forged_value']);

export class GameService {
  constructor({ audit = () => {}, certificateProbe, botDelay = 600, rate = 20, budget = 8192, random = n => randomInt(n), uuid = randomUUID } = {}) {
    this.instance = uuid(); this.clients = new Map(); this.rooms = new Map(); this.records = new Map();
    this.audit = audit; this.certificateProbe = certificateProbe; this.botDelay = botDelay;
    this.rate = rate; this.budget = budget; this.random = random; this.uuid = uuid; this.budgetUsed = new Map();
    this.timers = new Set(); this.processing = [];
  }
  register(send, close = () => {}, bot = false) {
    const c = { id: this.uuid(), send, close, bot, hello: false, seq: 0, roomId: null, playerId: null, errors: 0,
      tokens: 40, refillAt: performance.now(), scenario: 'normal', runId: null, join: null };
    this.clients.set(c.id, c); return c;
  }
  emit(c, type, command, payload) {
    if (!this.clients.has(c.id)) return;
    c.send({ protocol_version: 1, server_instance_id: this.instance, message_seq: ++c.seq, type, command_id: command?.command_id ?? null, payload });
  }
  extension(c, type, command, payload) {
    c.send({ protocol_version: 'web-demo/1', type, command_id: command.command_id, payload });
  }
  event(c, command, node, outcome = 'passed', code = null, sequence = 0) {
    const id = this.uuid(); const room = this.rooms.get(c.roomId);
    const event = { event_id: id, trace_id: command?.command_id ?? this.uuid(), source: 'server_runtime', producer: 'server',
      node, outcome, sequence, room_id: room?.room_id ?? null, battle_id: room?.battle_id ?? null,
      command_id: command?.command_id ?? null, code, explanation_key: `${node}.${outcome}`, evidence_ref: id };
    this.audit({ timestamp: new Date().toISOString(), server_instance_id: this.instance, connection_id: c.id,
      experiment_run_id: room?.experiment_run_id ?? c.runId, ...event }); return event;
  }
  protocolError(c, command, code, stage = 'session', fatal = false) {
    this.emit(c, 'ProtocolError', command, { code, stage, fatal, events: [this.event(c, command, stage === 'decode' ? 'decode' : 'authorize', 'rejected', code)] });
    if (fatal) c.close();
  }
  receive(c, text) {
    const now = performance.now(); c.tokens = Math.min(40, c.tokens + (now - c.refillAt) * this.rate / 1000); c.refillAt = now;
    if (c.tokens < 1) { this.protocolError(c, null, 'RATE_LIMITED'); return; } c.tokens--;
    let obj;
    try { obj = parseStrict(text); } catch { /* strict decoder produces the error */ }
    if (obj?.web_demo_version === 1) { this.control(c, obj); return; }
    const result = decode(text);
    if (result.error) {
      c.errors++; this.protocolError(c, result.command_id ? { command_id: result.command_id } : null, result.error,
        result.error === 'UNSUPPORTED_VERSION' ? 'version' : 'decode', c.errors >= 3 || result.error === 'UNSUPPORTED_VERSION'); return;
    }
    c.errors = 0;
    const start = performance.now();
    this.handle(c, result.message);
    if (result.message.type === 'PlayCard') {
      this.processing.push((performance.now() - start) * 1000); this.processing = this.processing.slice(-1000);
    }
  }
  handle(c, m) {
    if (m.type === 'Hello') {
      if (c.hello) return this.protocolError(c, m, 'UNEXPECTED_MESSAGE');
      c.hello = true; return this.emit(c, 'HelloAck', m, { connection_id: c.id, ruleset_version: RULESET, scenario: c.scenario, experiment_run_id: c.runId });
    }
    if (!c.hello) return this.protocolError(c, m, 'HELLO_REQUIRED');
    if (m.server_instance_id !== this.instance) return this.protocolError(c, m, 'INSTANCE_MISMATCH');
    if (m.type === 'JoinRoom') return this.join(c, m);
    let room = this.rooms.get(c.roomId);
    if (!room) return this.protocolError(c, m, 'NOT_JOINED');
    if (m.room_id !== room.room_id) return this.protocolError(c, m, 'NOT_ROOM_MEMBER');
    if (m.type === 'SyncState') return this.emit(c, 'StateUpdate', m, { reason: 'sync', snapshot: snapshot(room, c.playerId) });
    if (m.type === 'LeaveRoom') { this.emit(c, 'LeaveRoomResult', m, { status: 'applied', code: null }); this.disconnect(c); c.close(); return; }
    const cache = this.records.get(room.room_id), key = `${c.playerId}:${m.command_id}`, cached = cache.get(key);
    const budgetKey = `${room.room_id}:${c.playerId}`;
    const canCache = (this.budgetUsed.get(budgetKey) ?? 0) < this.budget;
    const countCommand = () => this.budgetUsed.set(budgetKey, (this.budgetUsed.get(budgetKey) ?? 0) + 1);
    const events = [this.event(c, m, 'decode')];
    const reply = (status, code, original = null, evs = events) => this.emit(c, 'CommandResult', m, {
      status, code, original, snapshot: snapshot(this.rooms.get(c.roomId) ?? room, c.playerId), events: evs,
    });
    try {
      if (m.type === 'PlayCard' || m.type === 'EndTurn') ensure(m.battle_id === room.battle_id, 'BATTLE_MISMATCH');
      if (m.type === 'StartBattle' || m.type === 'SetReady') ensure(m.payload.lobby_generation === room.lobby_generation, 'LOBBY_MISMATCH');
      if (m.type === 'SetReady') ensure(room.phase === 'Waiting', 'INVALID_PHASE');
      if (m.type === 'RestartBattle') {
        const repeatSuccess = cached?.status === 'applied' && cached.fingerprint === canonical(m)
          && !room.battle_id && cached.outputGeneration === room.lobby_generation;
        ensure(m.battle_id === room.battle_id || repeatSuccess, 'BATTLE_MISMATCH');
      }
      events.push(this.event(c, m, 'authorize', 'passed', null, 1));
      if (cached) {
        ensure(cached.fingerprint === canonical(m), 'COMMAND_ID_CONFLICT');
        if (m.type === 'StartBattle' && cached.status === 'applied') ensure(cached.outputBattle === room.battle_id, 'LOBBY_MISMATCH');
        return reply('duplicate', 'DUPLICATE_COMMAND', { status: cached.status, code: cached.code, committed_revision: cached.revision },
          [...events, this.event(c, m, 'dedup', 'info', 'DUPLICATE_COMMAND', 2)]);
      }
      ensure(canCache, 'COMMAND_BUDGET_EXHAUSTED');
      events.push(this.event(c, m, 'dedup', 'passed', null, 2));
      let next = structuredClone(room), noop = false, reason;
      const player = next.players.find(p => p.player_id === c.playerId);
      if (m.type === 'SetReady') { noop = player.ready === m.payload.ready; player.ready = m.payload.ready; reason = 'ready'; }
      else if (m.type === 'StartBattle') {
        ensure(next.host_player_id === c.playerId, 'NOT_HOST'); ensure(next.phase === 'Waiting', 'INVALID_PHASE');
        ensure(next.players.length === 2 && next.players.every(p => p.ready && p.connected), 'NOT_READY');
        startBattle(next, m, this.random, this.uuid); reason = 'battle_started';
      } else if (m.type === 'RestartBattle') {
        ensure(next.host_player_id === c.playerId, 'NOT_HOST'); ensure(['Victory', 'Defeat'].includes(next.phase), 'INVALID_PHASE');
        ensure(next.lobby_generation < 4294967295, 'INVALID_PHASE');
        next.phase = 'Waiting'; next.battle_id = null; next.round = null; next.enemy = null; next.log = []; next.lobby_generation++;
        for (const p of next.players) Object.assign(p, EMPTY(), { ready: p.bot }); reason = 'restarted';
      } else {
        next = applyBattle(room, c.playerId, m, this.random, this.uuid); reason = m.type === 'PlayCard' ? 'card_played' : next.round !== room.round ? 'round_advanced' : 'turn_ended';
      }
      events.push(this.event(c, m, 'rule_check', 'passed', null, 3));
      if (!noop) next.revision++;
      this.rooms.set(next.room_id, next); room = next;
      const status = noop ? 'noop' : 'applied';
      cache.set(key, { fingerprint: canonical(m), status, code: null, revision: room.revision,
        outputBattle: room.battle_id, outputGeneration: room.lobby_generation }); countCommand();
      if (!noop) events.push(this.event(c, m, 'state_commit', 'passed', null, 4));
      reply(status, null);
      if (!noop) this.broadcast(room, c.id, reason);
      if (m.type === 'EndTurn' || (room.phase === 'PlayerPhase' && room.players.some(p => !p.bot && !p.hp))) this.scheduleBot(room.room_id);
    } catch (err) {
      const code = err instanceof RuleError ? err.code : 'INTERNAL_ERROR';
      if (!cached && canCache && !['COMMAND_BUDGET_EXHAUSTED', 'BATTLE_MISMATCH', 'LOBBY_MISMATCH', 'COMMAND_ID_CONFLICT'].includes(code)) {
        cache.set(key, { fingerprint: canonical(m), status: 'rejected', code, revision: null }); countCommand();
      }
      const node = events.length === 1 ? 'authorize' : events.length === 2 ? 'dedup' : 'rule_check';
      events.push(this.event(c, m, node, 'rejected', code, events.length));
      reply('rejected', code);
    }
  }
  join(c, m) {
    const reject = code => this.emit(c, 'JoinRoomResult', m, { status: 'rejected', code, player_id: null, snapshot: null });
    if (c.join?.id === m.command_id) {
      if (c.join.fingerprint !== canonical(m)) return reject('COMMAND_ID_CONFLICT');
      const room = this.rooms.get(c.roomId);
      return this.emit(c, 'JoinRoomResult', m, { status: 'duplicate', code: 'DUPLICATE_COMMAND', player_id: c.playerId, snapshot: room ? snapshot(room, c.playerId) : null });
    }
    if (c.roomId) return reject('ALREADY_JOINED');
    if (m.payload.experiment_run_id !== c.runId) return reject('EXPERIMENT_MISMATCH');
    let room;
    if (m.payload.mode === 'create') {
      if (this.rooms.size >= 16) return reject('SERVER_BUSY');
      room = { room_id: this.uuid(), revision: 0, lobby_generation: 1, phase: 'Waiting', battle_id: null, round: null,
        scenario: c.scenario, experiment_run_id: c.runId, players: [], host_player_id: null, enemy: null, log: [] };
      this.rooms.set(room.room_id, room); this.records.set(room.room_id, new Map());
    } else {
      room = this.rooms.get(m.payload.target_room_id);
      if (!room) return reject('ROOM_NOT_FOUND');
      if (room.experiment_run_id !== c.runId || room.scenario !== c.scenario) return reject('EXPERIMENT_MISMATCH');
      if (room.players.length >= 2) return reject('ROOM_FULL');
      if (room.phase !== 'Waiting') return reject('INVALID_PHASE');
    }
    c.playerId = this.uuid(); c.roomId = room.room_id;
    room.players.push({ player_id: c.playerId, connection_id: c.id, seat: room.players.length + 1,
      display_name: m.payload.display_name, ready: false, connected: true, bot: c.bot, ...EMPTY() });
    room.host_player_id ??= c.playerId; room.revision++;
    c.join = { id: m.command_id, fingerprint: canonical(m) };
    this.emit(c, 'JoinRoomResult', m, { status: 'applied', code: null, player_id: c.playerId, snapshot: snapshot(room, c.playerId) });
    this.broadcast(room, c.id, 'joined');
  }
  broadcast(room, except, reason) {
    for (const p of room.players) { const c = this.clients.get(p.connection_id); if (c && c.id !== except) this.emit(c, 'StateUpdate', null, { reason, snapshot: snapshot(room, p.player_id) }); }
  }
  command(c, type, payload = {}) {
    const room = this.rooms.get(c.roomId), battleScope = ['PlayCard', 'EndTurn', 'RestartBattle'].includes(type);
    return { protocol_version: 1, command_id: this.uuid(), server_instance_id: this.instance, room_id: room?.room_id ?? null,
      battle_id: battleScope ? room?.battle_id ?? null : null, round: ['PlayCard', 'EndTurn'].includes(type) ? room?.round ?? null : null, type, payload };
  }
  control(c, m) {
    const keys = m.type === 'QuickStart' ? ['web_demo_version', 'type', 'command_id', 'scenario', 'display_name'] : ['web_demo_version', 'type', 'command_id', 'case'];
    if (!c.hello || !uuidPattern.test(m.command_id) || Object.keys(m).some(k => !keys.includes(k)) || keys.some(k => !(k in m))) return this.protocolError(c, null, 'MALFORMED_MESSAGE', 'decode');
    if (c.roomId) return this.extension(c, 'ControlResult', m, { status: 'rejected', code: 'ALREADY_JOINED' });
    if (m.type === 'CertificateProbe' && ['untrusted', 'hostname'].includes(m.case)) {
      if (c.probing) return this.extension(c, 'ControlResult', m, { status: 'rejected', code: 'SERVER_BUSY' });
      c.probing = true;
      Promise.resolve().then(() => this.certificateProbe(m.case)).then(result => {
        if (this.clients.has(c.id)) { this.audit({ timestamp: new Date().toISOString(), connection_id: c.id, ...result }); this.extension(c, 'CertificateResult', m, result); }
      }).catch(() => this.extension(c, 'ControlResult', m, { status: 'rejected', code: 'INTERNAL_ERROR' })).finally(() => { c.probing = false; });
      return;
    }
    if (m.type !== 'QuickStart' || !SCENARIOS.has(m.scenario) || typeof m.display_name !== 'string'
      || [...m.display_name].length < 1 || [...m.display_name].length > 16 || /[\u0000-\u001f\u007f-\u009f]/u.test(m.display_name)) return this.protocolError(c, m, 'MALFORMED_MESSAGE', 'decode');
    c.scenario = m.scenario; c.runId = m.scenario === 'normal' ? null : this.uuid();
    this.handle(c, this.command(c, 'JoinRoom', { mode: 'create', target_room_id: null, display_name: m.display_name, experiment_run_id: c.runId }));
    if (!c.roomId) return this.extension(c, 'ControlResult', m, { status: 'rejected', code: 'SERVER_BUSY' });
    const bot = this.register(() => {}, () => {}, true); bot.hello = true; bot.scenario = c.scenario; bot.runId = c.runId;
    this.handle(bot, this.command(bot, 'JoinRoom', { mode: 'join', target_room_id: c.roomId, display_name: '回声 · AI 队友', experiment_run_id: c.runId }));
    for (const player of [c, bot]) this.handle(player, this.command(player, 'SetReady', { ready: true, lobby_generation: 1 }));
    this.handle(c, this.command(c, 'StartBattle', { lobby_generation: 1 }));
    this.extension(c, 'ControlResult', m, { status: 'applied', code: null, bot_player_id: bot.playerId });
  }
  later(fn, delay) { const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, delay); timer.unref(); this.timers.add(timer); return timer; }
  scheduleBot(roomId) {
    const room = this.rooms.get(roomId);
    if (!room || room.botPending || room.phase !== 'PlayerPhase') return;
    const bot = room.players.find(p => p.bot && p.hp && !p.ended_turn);
    const human = room.players.find(p => !p.bot);
    if (!bot || (human?.hp && !human.ended_turn)) return;
    room.botPending = true;
    this.later(() => {
      let active = this.rooms.get(roomId); if (!active) return; active.botPending = false;
      const c = this.clients.get(bot.connection_id); if (!c || active.phase !== 'PlayerPhase') return;
      for (let i = 0; i < 4; i++) {
        active = this.rooms.get(roomId); const player = active.players.find(p => p.bot);
        if (active.phase !== 'PlayerPhase' || player.ended_turn || !player.hp) break;
        const card = [...player.hand].sort((a, b) => (CARDS[b.definition_id].kind === 'attack' ? 100 : 0) - (CARDS[a.definition_id].kind === 'attack' ? 100 : 0))
          .find(x => CARDS[x.definition_id].cost <= player.energy);
        if (!card) break;
        const def = CARDS[card.definition_id], target = def.kind === 'attack' ? { kind: 'enemy', entity_id: active.enemy.entity_id } : { kind: 'self', entity_id: player.player_id };
        this.handle(c, this.command(c, 'PlayCard', { card_instance_id: card.card_instance_id, target }));
      }
      active = this.rooms.get(roomId);
      if (active?.phase === 'PlayerPhase') this.handle(c, this.command(c, 'EndTurn'));
    }, this.botDelay);
  }
  disconnect(c) {
    if (!this.clients.has(c.id)) return;
    this.clients.delete(c.id); const room = this.rooms.get(c.roomId); if (!room) return;
    const p = room.players.find(x => x.player_id === c.playerId); if (p) p.connected = false;
    const survivors = room.players.filter(p => !p.bot && p.connected && this.clients.has(p.connection_id));
    if (!survivors.length) { this.removeRoom(room); return; }
    room.phase = ['PlayerPhase', 'Aborted'].includes(room.phase) ? 'Aborted' : 'Closed';
    addLog(room, { command_id: this.uuid() }, 'aborted', null, null, null, null, this.uuid); room.revision++;
    this.broadcast(room, null, room.phase === 'Aborted' ? 'aborted' : 'closed');
    const closeRoom = () => {
      if (!this.rooms.has(room.room_id)) return;
      room.phase = 'Closed'; room.revision++;
      for (const survivor of survivors) { const client = this.clients.get(survivor.connection_id); if (client) { this.emit(client, 'RoomClosed', null, { reason: 'expired', snapshot: snapshot(room, client.playerId) }); client.close(); } }
      this.removeRoom(room);
    };
    if (room.phase === 'Aborted') this.later(closeRoom, 60000); else closeRoom();
  }
  removeRoom(room) {
    this.rooms.delete(room.room_id); this.records.delete(room.room_id);
    for (const key of [...this.budgetUsed.keys()]) if (key.startsWith(`${room.room_id}:`)) this.budgetUsed.delete(key);
    for (const p of room.players) if (p.bot) this.clients.delete(p.connection_id);
  }
  close() { for (const timer of this.timers) clearTimeout(timer); this.timers.clear(); this.clients.clear(); this.rooms.clear(); this.records.clear(); this.budgetUsed.clear(); }
}
