// A's black-box contract check. The QUIC service must already be running.
// The optional Node reference is a separate invocation, never a fallback.
import assert from 'node:assert/strict';
import { withFirefox } from '../prototypes/quic-echo/firefox.mjs';
import { serveStatic } from '../server/static.mjs';
import { origin } from '../server/loopback-https.mjs';
import { createApp } from '../server/index.mjs';

const reference = process.argv[2] === '--ws-reference';
const shutdown = process.argv[2] === '--shutdown';
const ai = process.argv[2] === '--ai';
assert.ok(process.argv.length === (reference || shutdown || ai ? 3 : 2),
  'Usage: node tests/s5-room.mjs [--ws-reference | --shutdown | --ai]');
const app = reference ? await createApp({ port: 0, lab: false }) : null;
const close = reference ? () => app.close() : await serveStatic();
try {
  await withFirefox(async browser => {
    const page = await browser.newPage();
    let sockets = 0;
    page.on('websocket', () => sockets++);
    assert.equal((await page.goto(app?.url ?? origin + '/frames')).status(), 200);
    if (shutdown) {
      await page.exposeFunction('roomReady', () => {
        console.log('Room joined. Both players ready. Press Ctrl+C in the room server terminal within 60 seconds.');
      });
    }
    const cases = shutdown ? ['12-shutdown'] : ai ? ['16'] : ['01', '02', '09', '11'];
    for (const id of cases) {
      const mode = reference ? 'ws' : 'quic';
      const summary = await page.evaluate(scenario, { mode, id });
      if (!reference) assert.equal(sockets, 0, 'QUIC test opened a WebSocket');
      console.log(reference ? 'WS reference only' : 'QUIC endpoint', 'S5-' + id, JSON.stringify(summary));
    }
  }, { trust: !reference });
} finally {
  await close();
}

// Runs inside Firefox. Only aliases, message kinds, verdicts and counters leave the page.
async function scenario({ mode, id }) {
  const { selectTransport } = await import('/transport/index.mjs');
  const { createSession } = await import('/transport/session.mjs');
  const { CARDS } = await import('/shared/cards.mjs');
  const { openTransport, transportName } = selectTransport(mode);
  const clients = [], steps = [];
  let failure;
  const check = (ok, label) => {
    if (failure || !ok) throw new Error('S5-' + id + ' ' + (failure ?? label));
  };
  check(transportName === (mode === 'quic' ? 'webtransport_quic' : 'ws_unencrypted'), 'transport');
  const canonical = obj => JSON.stringify(obj, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  const visible = ({ viewer_player_id, self_hand, ...rest }) => canonical(rest);
  const hand = s => s.self_hand.map(c => c.card_instance_id);

  async function connect(alias) {
    const c = { alias, seq: 0, pushes: [], handshake: [], traces: new Map() };
    clients.push(c);
    c.session = createSession(openTransport, {
      onActivity() {},
      onConnectionEvent(event) { c.handshake.push(event); },
      onTrace(trace) {
        if (trace.kind === 'command') c.traces.set(trace.attempt_id, trace);
      },
      onClose() {
        if (c.onShutdown) c.onShutdown();
        else if (!c.closing) failure ??= alias + ' disconnected';
      },
      onError() { failure ??= alias + ' invalid message'; },
      onMessage(m, req) {
        if (m.type === 'ControlResult' && id === '16') {
          if (m.message_seq !== undefined || req?.type !== 'QuickStart') failure ??= 'control sequence';
          return;
        }
        if (m.message_seq !== ++c.seq) failure ??= alias + ' message_seq';
        if (m.type === 'HelloAck') {
          c.instance = m.server_instance_id;
          c.connection = m.payload.connection_id;
        }
        const p = m.payload, s = p.snapshot;
        if (id === '16' && !c.player && p.reason === 'battle_started') c.player = s?.viewer_player_id;
        if (p.player_id && !c.player) c.player = p.player_id;
        if (s && (s.viewer_player_id !== c.player || (c.view && c.view.room_id !== s.room_id))) {
          failure ??= alias + ' wrong recipient or room';
        }
        steps.push([alias, c.seq, req?.type ?? 'push', m.type, p.code ?? p.status ?? p.reason, s?.revision]);
        if (m.command_id === null) {
          c.pushes.push(m);
          c.wake?.();
        }
      },
    });
    await c.session.connect();
    check(c.instance && c.instance === clients[0].instance && c.connection
      && clients.every(other => other === c || other.connection !== c.connection), 'Hello identity');
    check(c.handshake.map(e => e.node).join() === 'connection_start,connection_ready'
      && c.handshake[0].trace_id === c.handshake[1].trace_id, 'connection events');
    c.command = (type, payload) => c.session.command(type, c.view, payload);
    return c;
  }

  async function send(c, req, expected = 'applied') {
    const m = await c.session.request(req);
    const p = m.payload;
    const verdict = p.code ?? p.status ?? p.reason;
    check(m.command_id === req.command_id && verdict === expected,
      c.alias + ' ' + req.type + ' expected ' + expected + ', received ' + m.type + '/' + verdict);
    if (mode === 'quic' && req.type === 'PlayCard' && expected === 'applied') {
      const plays = [...c.traces.values()].filter(t => t.command_id === req.command_id);
      const [play] = plays;
      check(plays.length === 1 && play.connection_trace_id === c.handshake[0].trace_id
        && play.connection_id === c.connection && play.result === 'applied' && play.revision === p.snapshot.revision
        && play.steps.filter(e => e.node === 'state_commit' && e.producer === 'server').length === 1
        && play.steps.at(-1)?.node === 'receipt', 'PlayCard trace');
    }
    if (expected === 'DUPLICATE_COMMAND' && m.type === 'CommandResult') {
      check(p.original.status === 'applied' && p.original.committed_revision === c.view.revision, 'original verdict');
    }
    return m;
  }

  async function push(c) {
    if (!c.pushes.length) {
      let timer;
      try {
        await new Promise((resolve, reject) => {
          c.wake = resolve;
          timer = setTimeout(() => reject(new Error(c.alias + ' push timeout')), 5000);
        });
      } finally { clearTimeout(timer); c.wake = null; }
    }
    const m = c.pushes.shift();
    check(m.type === 'StateUpdate' && m.command_id === null, 'unexpected push');
    return m.payload.snapshot;
  }

  function compare(a, b, rev) {
    check(a.view.revision === rev && b.view.revision === rev && visible(a.view) === visible(b.view), 'public state');
    check(a.player !== b.player && a.view.players.length === 2, 'seat binding');
    check(!hand(a.view).some(card => hand(b.view).includes(card)), 'overlapping hands');
  }

  async function commit(c, req) {
    const rev = (c.view ?? c.peer.view).revision + 1;
    c.view = (await send(c, req)).payload.snapshot;
    c.peer.view = await push(c.peer);
    compare(c, c.peer, rev);
    return req;
  }

  async function sync(c) {
    const m = await send(c, c.command('SyncState'), 'sync');
    check(!c.pushes.length && canonical(m.payload.snapshot) === canonical(c.view), 'sync changed view or extra push');
  }

  const join = (c, room = null) => c.command('JoinRoom', { mode: room ? 'join' : 'create',
    display_name: '同名', target_room_id: room, experiment_run_id: null });
  async function room(x, y) {
    const a = await connect(x), b = await connect(y);
    a.peer = b;
    b.peer = a;
    a.create = join(a);
    a.view = (await send(a, a.create)).payload.snapshot;
    check(a.view.revision === 1 && a.view.host_player_id === a.player && a.view.lobby_generation === 1, 'creation');
    await commit(b, join(b, a.view.room_id));
    return [a, b];
  }

  async function unchanged(c, req, code) {
    const { payload } = await send(c, req, code);
    if (payload.snapshot) check(canonical(payload.snapshot) === canonical(c.view), 'unexpected state change');
    return payload;
  }

  async function start(a, b, retry = false) {
    const generation = { lobby_generation: a.view.lobby_generation };
    const ready = c => c.command('SetReady', { ...generation, ready: true });
    const first = await commit(a, ready(a));
    if (retry) {
      await unchanged(a, first, 'DUPLICATE_COMMAND');
      await unchanged(a, ready(a), 'noop');
    }
    await commit(b, ready(b));
    const begin = await commit(a, a.command('StartBattle', generation));
    check(a.view.phase === 'PlayerPhase' && a.view.round === 1 && a.view.battle_id, 'battle start');
    if (retry) await unchanged(a, begin, 'DUPLICATE_COMMAND');
    return { first, begin };
  }

  function attack(c) {
    // Five cards drawn from nine, only four non-attacks. One attack per living player per round.
    const card = c.view.self_hand.find(k => CARDS[k.definition_id].kind === 'attack');
    check(card, 'missing attack');
    return c.command('PlayCard', { card_instance_id: card.card_instance_id,
      target: { kind: 'enemy', entity_id: c.view.enemy.entity_id } });
  }

  async function turn(a, b) {
    for (const c of [a, b]) {
      const req = attack(c);
      await commit(c, req);
      check(!hand(c.view).includes(req.payload.card_instance_id), 'played card still in hand');
      if (c.view.phase === 'Victory') return;
    }
    await commit(a, a.command('EndTurn'));
    await commit(b, b.command('EndTurn'));
  }

  try {
    if (id === '16') {
      const human = await connect('A');
      const name = '回声 · AI 队友';
      const control = await send(human, { web_demo_version: 1, type: 'QuickStart',
        command_id: crypto.randomUUID(), scenario: 'normal', display_name: name });
      human.view = await push(human);
      const bot = control.payload.bot_player_id;
      check(bot && bot !== human.player && human.view.host_player_id === human.player
        && human.view.players.some(p => p.player_id === bot) && human.view.players.every(p => p.display_name === name),
        'same-name AI seats');
      let aiMoves = 0;
      while (human.view.phase === 'PlayerPhase') {
        const round = human.view.round;
        check(round <= 8, 'AI terminal state missing');
        human.view = (await send(human, attack(human))).payload.snapshot;
        if (human.view.phase !== 'PlayerPhase') break;
        human.view = (await send(human, human.command('EndTurn'))).payload.snapshot;
        while (human.view.phase === 'PlayerPhase' && human.view.round === round) {
          const next = await push(human);
          check(next.revision === human.view.revision + 1 && next.public_log.some(
            e => e.revision === next.revision && e.actor_id === bot), 'AI action');
          human.view = next;
          aiMoves++;
        }
      }
      check(aiMoves > 0 && ['Victory', 'Defeat'].includes(human.view.phase), 'AI terminal');
      await sync(human);
      return { connections: 1, frames: steps.length, aiMoves, phase: human.view.phase, steps };
    }
    const [a, b] = await room('A', 'B');
    if (id === '12-shutdown') {
      await start(a, b);
      const closed = clients.map(c => new Promise(resolve => {
        c.onShutdown = () => {
          const [m] = c.pushes;
          const valid = c.pushes.length === 1 && m.type === 'RoomClosed'
            && m.payload.reason === 'server_shutdown' && canonical(m.payload.snapshot) === canonical(c.view);
          resolve({ player: c.alias, notified: valid });
        };
      }));
      let timer;
      try {
        await window.roomReady();
        const results = await Promise.race([
          Promise.all(closed),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('S5-12 shutdown timeout')), 60000);
          }),
        ]);
        check(results.every(r => r.notified), 'expected one RoomClosed(server_shutdown) per player before disconnect '
          + JSON.stringify(results));
        return { connections: clients.length, frames: steps.length, steps, results };
      } finally { clearTimeout(timer); }
    }
    if (id === '02') {
      await unchanged(a, a.create, 'DUPLICATE_COMMAND');
      await unchanged(a, { ...a.create, payload: { ...a.create.payload, display_name: '改名' } }, 'COMMAND_ID_CONFLICT');
      await unchanged(a, join(a), 'ALREADY_JOINED');
      const req = b.command('SyncState');
      const error = await unchanged(b, { ...req, server_instance_id: crypto.randomUUID() }, 'INSTANCE_MISMATCH');
      check(error.fatal === false && error.stage === 'session', 'wrong instance error');
      await unchanged(b, req, 'sync');
    } else if (id === '11') {
      const [c, d] = await room('C', 'D');
      check(a.view.room_id !== c.view.room_id, 'room collision');
      await start(a, b);
      const { begin } = await start(c, d);
      const play = attack(b);
      a.closing = true;
      a.session.disconnect();
      const aborted = await push(b);
      check(aborted.phase === 'Aborted' && aborted.revision === b.view.revision + 1, 'disconnect');
      b.view = aborted;
      await unchanged(b, play, 'INVALID_PHASE');
      await sync(c);
      await sync(d);
      await unchanged(c, begin, 'DUPLICATE_COMMAND');
      await turn(c, d);
      check(c.view.round === 2, 'second room stalled');
      await sync(c);
      await sync(d);
    } else {
      if (id === '01') {
        const third = await connect('C');
        await send(third, join(third, a.view.room_id), 'ROOM_FULL');
        third.closing = true;
        third.session.disconnect();
      }
      const { first, begin } = await start(a, b, id === '09');
      await turn(a, b);
      check(a.view.round === 2, 'round transition');
      await sync(a);
      await sync(b);
      while (a.view.phase === 'PlayerPhase') {
        check(a.view.round <= 7, 'terminal state missing');
        await turn(a, b);
      }
      check(['Victory', 'Defeat'].includes(a.view.phase), 'terminal state');
      if (id === '09') {
        const old = a.view.battle_id;
        const restart = await commit(a, a.command('RestartBattle'));
        check(a.view.phase === 'Waiting' && !a.view.battle_id && a.view.lobby_generation === 2
          && a.view.players.every(p => !p.ready), 'restart');
        await unchanged(a, restart, 'DUPLICATE_COMMAND');
        await start(a, b);
        check(a.view.battle_id !== old, 'battle identity reused');
        await unchanged(a, begin, 'LOBBY_MISMATCH');
        await unchanged(a, restart, 'BATTLE_MISMATCH');
        await unchanged(a, first, 'LOBBY_MISMATCH');
      }
    }
    if (id !== '11') await sync(a);
    await sync(b);
    return { connections: clients.length, frames: steps.length, steps };
  } finally {
    for (const c of clients) { c.closing = true; c.session.disconnect(); }
  }
}
