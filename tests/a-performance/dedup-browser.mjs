// Two independent v1 sessions in a headless Firefox page. The full snapshots,
// application messages and all stable identifiers stay in the page.
export async function drive({ round, count, playOnly = false }) {
  const { selectTransport } = await import('/transport/index.mjs');
  const { createSession } = await import('/transport/session.mjs');
  const { CARDS } = await import('/shared/cards.mjs');
  const { openTransport, transportName } = selectTransport('quic');
  const clients = [], ids = new Set(), battles = new Set();
  let failure, closing = false, index = 0, phase = 'connect', revision = 0, frameCount = 0;
  const check = (ok, why) => { if (!ok || failure) throw new Error(failure ?? why); };
  const sleep = ms => new Promise(done => setTimeout(done, ms));
  const canonical = value => JSON.stringify(value, (_, obj) => obj && typeof obj === 'object' && !Array.isArray(obj)
    ? Object.fromEntries(Object.keys(obj).sort().map(key => [key, obj[key]])) : obj);
  const shared = ({ viewer_player_id, self_hand, ...rest }) => canonical(rest);
  const reasons = new Set(['RATE_LIMITED', 'ROUND_MISMATCH', 'COMMAND_ID_CONFLICT', 'SERVER_BUSY',
    'COMMAND_BUDGET_EXHAUSTED', 'transport', 'sequence', 'timeout', 'receipt', 'identity',
    'authorization', 'push', 'revision', 'projection', 'duplicate', 'changed', 'unique',
    'timing', 'reused', 'attack', 'generation', 'serialization', 'outcome', 'trace']);
  function reason(value, fallback) { return reasons.has(value) ? value : fallback; }
  async function connect(seat) {
    const c = { seat, seq: 0, queue: [], next: 0, writes: 0 };
    clients.push(c);
    c.session = createSession(callbacks => {
      const channel = openTransport(callbacks);
      return { ...channel, send(text) {
        c.writes++;
        c.last = text;
        return channel.send(text);
      } };
    }, {
      onActivity() {},
      onClose() { if (!closing) failure ??= 'transport'; },
      onError() { failure ??= 'transport'; },
      onMessage(m) {
        if (++c.seq !== m.message_seq) failure ??= 'sequence';
        if (m.command_id === null) {
          if (m.type !== 'StateUpdate') failure ??= reason(m.payload?.code, 'push');
          c.queue.push(m.payload.snapshot);
          c.wake?.();
        }
      },
    });
    const hello = await c.session.connect();
    c.connection = hello.payload.connection_id;
    c.instance = hello.server_instance_id;
    c.command = (type, payload) => c.session.command(type, c.view, payload);
    return c;
  }

  async function send(c, req) {
    // Each connection refills at 20 commands/s. Include all control and sync traffic.
    while (performance.now() < c.next) await sleep(Math.ceil(c.next - performance.now()));
    c.next = performance.now() + 55;
    const writes = c.writes;
    const reply = await c.session.request(req);
    frameCount++;
    check(c.writes === writes + 1 && reply.command_id === req.command_id, 'receipt');
    return reply.payload;
  }
  async function push(c) {
    if (!c.queue.length) {
      let timer;
      try {
        await new Promise((resolve, reject) => {
          c.wake = resolve;
          timer = setTimeout(() => reject(new Error('timeout')), 5000);
        });
      } finally { clearTimeout(timer); c.wake = null; }
    }
    check(c.queue.length === 1, 'push');
    return c.queue.shift();
  }
  function compare(c, other, expected) {
    check(c.view.revision === expected && other.view.revision === expected, 'revision');
    check(c.view.viewer_player_id !== other.view.viewer_player_id && clients.every(p =>
      p.view.players.some(actor => actor.seat === p.seat && actor.player_id === p.view.viewer_player_id)), 'identity');
    check(shared(c.view) === shared(other.view), 'projection');
    revision = expected;
  }
  async function commit(c, req) {
    const p = await send(c, req);
    check(p.status === 'applied', reason(p.code, 'unique'));
    c.view = p.snapshot;
    c.peer.view = await push(c.peer);
    compare(c, c.peer, revision + 1);
    return p;
  }
  async function begin(host, guest) {
    phase = 'lobby';
    if (host.view.phase !== 'Waiting') {
      check(['Victory', 'Defeat'].includes(host.view.phase), 'outcome');
      await commit(host, host.command('RestartBattle'));
    }
    const generation = { lobby_generation: host.view.lobby_generation };
    check(generation.lobby_generation === battles.size + 1, 'generation');
    for (const c of [host, guest]) await commit(c, c.command('SetReady', { ...generation, ready: true }));
    await commit(host, host.command('StartBattle', generation));
    check(host.view.phase === 'PlayerPhase' && host.view.battle_id && !battles.has(host.view.battle_id), 'reused');
    battles.add(host.view.battle_id);
  }
  async function pair(c) {
    const before = revision;
    const card = c.view.self_hand.find(k => CARDS[k.definition_id].kind === 'attack');
    check(card, 'attack');
    const req = c.command('PlayCard', { card_instance_id: card.card_instance_id,
      target: { kind: 'enemy', entity_id: c.view.enemy.entity_id } });
    check(!ids.has(req.command_id), 'reused');
    ids.add(req.command_id);
    phase = 'unique';
    const first = await commit(c, req);
    const raw = c.last;
    const commits = p => p.events.filter(e => e.node === 'state_commit' && e.outcome === 'passed').length;
    check(commits(first) === 1, 'trace');
    if (playOnly) {
      await window.recordPlay(index, first.status);
      return;
    }
    const own = canonical(c.view), peer = canonical(c.peer.view);
    phase = 'duplicate';
    const second = await send(c, req);
    check(c.last === raw, 'serialization');
    check(second.status === 'duplicate' && second.code === 'DUPLICATE_COMMAND'
      && second.original?.status === first.status && second.original.committed_revision === revision,
      reason(second.code, 'duplicate'));
    check(commits(second) === 0 && canonical(second.snapshot) === own, 'changed');
    phase = 'sync';
    const synced = await send(c.peer, c.peer.command('SyncState'));
    check(synced.reason === 'sync' && canonical(synced.snapshot) === peer
      && clients.every(p => !p.queue.length), 'changed');
    compare(c, c.peer, revision);
    const n = (round - 1) * count + index;
    await window.recordPair({ index, seat: c.seat, battle: battles.size, before, after: first.snapshot.revision,
      repeat: second.snapshot.revision, result: first.status, repeated: second.status,
      original: second.original.status, commits: commits(first), extra: commits(second), alias: n });
  }
  try {
    check(transportName === 'webtransport_quic', 'transport');
    const a = await connect(1), b = await connect(2);
    check(a.instance && a.instance === b.instance && a.connection && b.connection && a.connection !== b.connection, 'identity');
    a.peer = b;
    b.peer = a;
    phase = 'join';
    const join = (c, id = null) => c.command('JoinRoom', {
      mode: id ? 'join' : 'create', display_name: 'S9', target_room_id: id, experiment_run_id: null,
    });
    a.view = (await send(a, join(a))).snapshot;
    revision = a.view.revision;
    check(revision === 1, 'revision');
    await commit(b, join(b, a.view.room_id));
    while (index < count) {
      await begin(a, b);
      while (a.view.phase === 'PlayerPhase' && index < count) {
        for (const c of clients) {
          index++;
          await pair(c);
          if (index === count || c.view.phase !== 'PlayerPhase') break;
        }
        if (index === count || a.view.phase !== 'PlayerPhase') break;
        phase = 'turn';
        for (const c of clients) await commit(c, c.command('EndTurn'));
      }
    }
    check(!failure && ids.size === count, 'outcome');
    return { round, count, battles: battles.size, revision, frames: frameCount, connections: clients.length };
  } catch (err) {
    return { round, index, phase, failure: reason(failure ?? err.message, 'unclassified') };
  } finally {
    closing = true;
    for (const c of clients) c.session?.disconnect();
  }
}
