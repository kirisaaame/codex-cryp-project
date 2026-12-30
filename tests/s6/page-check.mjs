import { isDeepStrictEqual as equal } from 'node:util';
import { uuid } from '../../prototypes/quic-echo/evidence/records.mjs';
import { indexTransport, shutdownSteps, transportTable } from './correlate.mjs';
import { roomShutdown } from '../room-shutdown.mjs';

function check(ok, reason) {
  if (!ok) throw new Error('B163: ' + reason);
}
function one(items, predicate, reason) {
  const hits = items.filter(predicate);
  check(hits.length === 1, reason);
  return hits[0];
}
const events = (client, name) => client.rows.filter(r => r.event === name);
const single = (client, name) => one(client.rows, r => r.event === name, name);
const order = (client, row) => client.rows.indexOf(row) + 1;
const frames = client => events(client, 'decoded').map(r => r.data);

function summary(client, run, status) {
  const { connection } = client.summary;
  check(client.run === run && uuid(client.trace) && connection.trace_id === client.trace &&
    connection.status === status && connection.events.every(e => e.trace_id === client.trace), 'connection trace');
  one(connection.events, e => e.node === 'connection_start', 'summary count');
  one(connection.events, e => e.node === (status === 'failed' ? 'connection_failed' : 'connection_ready'), 'summary outcome');
}

export function paired(pair, revision) {
  const [a, b] = pair;
  function visible({ viewer_player_id, self_hand, ...rest }) { return rest; }
  check(a.revision === revision && a.phase === 'PlayerPhase' && uuid(a.room_id) && uuid(a.battle_id) &&
    a.viewer_player_id !== b.viewer_player_id && equal(visible(a), visible(b)), 'public views');
  for (const [me, other] of [[a, b], [b, a]]) {
    check(me.players.length === 2 && me.players.some(p => p.player_id === me.viewer_player_id) &&
      me.self_hand.length > 0 && me.self_hand.every(card => uuid(card.card_instance_id) &&
        !JSON.stringify(other).includes(card.card_instance_id)), 'private views');
  }
}

function binding(client, wire) {
  const hello = one(frames(client), m => m.type === 'HelloAck', 'HelloAck');
  check(hello.server_instance_id === wire.id && hello.payload.scenario === 'normal' &&
    hello.payload.experiment_run_id === null && hello.message_seq === 1, 'instance');
  return one(wire.connections, c => c.connection_id === hello.payload.connection_id, 'connection');
}

function transport(wire, clients, start) {
  const aliases = new Map();
  for (const [i, client] of clients.entries()) {
    const c = binding(client, wire);
    const alias = 'C' + (i + start);
    aliases.set(c.connection_id, alias);
    for (const [j, r] of c.requests.entries()) {
      check(uuid(r.command_id) && !aliases.has(r.command_id), 'ambiguous request');
      aliases.set(r.command_id, alias + '-Q' + (j + 1));
    }
  }
  return transportTable(wire, aliases);
}

// Numeric references are local to the named server table or client row list.
// Only fixed names and validated numbers leave the collector.
export function session(client, wire, alias) {
  const c = binding(client, wire);
  const decoded = events(client, 'decoded'), delivered = events(client, 'delivered');
  const sent = events(client, 'sent');
  const outputs = [...c.requests, ...(c.pushes ?? [])].sort((a, b) => a.write_seq - b.write_seq);
  check(decoded.length === outputs.length && delivered.length === outputs.length &&
    sent.length === c.requests.length && new Set(sent.map(r => r.data.command_id)).size === sent.length, 'counts');
  const messages = outputs.map((out, i) => {
    const m = decoded[i].data;
    check(m.server_instance_id === wire.id && m.type === out.code && m.command_id === out.command_id &&
      m.message_seq === i + 1 && out.message_seq === m.message_seq && out.write_seq === i + 1 &&
      out.queued < out.written && out.written < c.fin && equal(delivered[i].data, m) &&
      order(client, decoded[i]) < order(client, delivered[i]), 'receipt binding');
    const row = { type: out.code, message_seq: out.message_seq, write_seq: out.write_seq,
      queued: out.queued, written: out.written, decoded: order(client, decoded[i]), delivered: order(client, delivered[i]) };
    const revision = m.payload.snapshot?.revision;
    if (revision !== undefined) {
      check(Number.isSafeInteger(revision) && revision > 0, 'revision');
      row.revision = revision;
    }
    if (out.command_id !== null) {
      const j = c.requests.indexOf(out), request = sent[j];
      check(out.result === 'passed' && out.decode < out.queued && request.data.command_id === out.command_id &&
        request.data.server_instance_id === (j === 0 ? null : wire.id), 'request');
      const action = request.data.type;
      check(['Hello', 'JoinRoom', 'SetReady', 'StartBattle', 'PlayCard', 'LeaveRoom'].includes(action), 'action');
      Object.assign(row, { command: alias + '-Q' + (j + 1), action, send_seq: j + 1,
        sent: order(client, request), decode: out.decode });
    }
    return row;
  });
  const { rx, tx, rx_bytes, tx_bytes } = wire.rows[c.udp - 1];
  return { alias, messages, server_fin: c.fin, disconnected: c.disconnected,
    udp: { order: c.udp, rx, tx, rx_bytes, tx_bytes }, closed: c.closed };
}

export function shutdown(client, last, end, table) {
  const notice = one(frames(client), m => m.type === 'RoomClosed', 'notice');
  const fin = single(client, 'fin'), callback = single(client, 'callback');
  const final = table.messages.at(-1);
  check(final.type === 'RoomClosed' && notice.payload.reason === 'server_shutdown' && notice.command_id === null &&
    equal(last, notice.payload.snapshot) && equal(last, end.snapshot) && !end.connected, 'final view');
  check(final.delivered < order(client, fin) && order(client, fin) < order(client, callback) &&
    !events(client, 'failed').length && single(client, 'closed'), 'FIN order');
  return { alias: table.alias, reason: 'server_shutdown', revision: final.revision,
    queued: final.queued, written: final.written, server_fin: table.server_fin,
    decoded: final.decoded, delivered: final.delivered, client_fin: order(client, fin),
    callback: order(client, callback), personal_view_match: true };
}

export function plays(d, wire, tables, expected = 2) {
  const [host, peer] = d.clients;
  const { traces } = host.summary;
  const sends = events(host, 'sent').filter(r => r.data.type === 'PlayCard');
  const animations = events(host, 'animation');
  const pushes = frames(peer).filter(m => m.type === 'StateUpdate' && m.payload.reason === 'card_played');
  const connection = binding(host, wire).connection_id;
  check([traces, sends, animations, pushes, events(host, 'insert')].every(l => l.length === expected) &&
    new Set(traces.map(t => t.attempt_id)).size === expected && !events(peer, 'animation').length, 'play count');
  return sends.map(({ data: cmd }, i) => {
    const id = cmd.command_id, t = traces[i], next = d.views[i + 1];
    const reply = one(frames(host), m => m.command_id === id, 'play receipt');
    check(cmd.room_id === next[0].room_id && cmd.battle_id === next[0].battle_id &&
      reply.type === 'CommandResult' && reply.payload.status === 'applied' &&
      equal(reply.payload.snapshot, next[0]) && equal(pushes[i].payload.snapshot, next[1]), 'play outcome');
    const commit = one(reply.payload.events, e => e.node === 'state_commit', 'commit count');
    check(commit.command_id === id && commit.source === 'server_runtime' &&
      t.command_id === id && t.connection_trace_id === host.trace && t.status === 'applied' &&
      uuid(t.attempt_id) && t.attempt_id === animations[i].data, 'trace');
    const insert = one(events(host, 'insert'), r => r.data === t.attempt_id, 'first snapshot');
    const updates = events(host, 'replace').filter(r => r.data === t.attempt_id);
    check(updates.length > 0 && updates.every(r => order(host, r) > order(host, insert)) &&
      order(host, animations[i]) > order(host, insert), 'snapshot replacement');
    for (const node of ['transport_send', 'state_commit', 'receipt']) {
      const e = one(t.events, e => e.node === node, 'trace ' + node);
      check(e.command_id === id && (node !== 'state_commit' || e.event_id === commit.event_id), 'trace event');
    }
    // RoomService logs enqueue after try_send. Concurrent stdout order alone
    // cannot prove actor causality; match all three unique identities instead.
    const room = {};
    for (const event of ['enqueued', 'dequeued', 'decided']) {
      const line = one(d.first.lines, l => l.startsWith('event=room_' + event + ' ') &&
        l.split(' ').includes('command_id=' + id), 'room ' + event);
      const expected = event === 'decided'
        ? 'room_id=' + cmd.room_id + ' player_id=' + next[0].viewer_player_id + ' command_id=' + id + ' status=Applied code=None'
        : 'connection_id=' + connection + ' command_id=' + id;
      check(line === 'event=room_' + event + ' ' + expected, 'room identity');
      room[event] = d.first.lines.indexOf(line) + 1;
    }
    const receipt = tables[0].messages[reply.message_seq - 1];
    return { attempt: 'A' + (i + 1), revision: next[0].revision, command: receipt.command,
      room, status: 'applied', commits: 1, peer_message_seq: pushes[i].message_seq,
      animation: order(host, animations[i]), replacements: updates.length, public_match: true, private_separate: true };
  });
}

export function assess(d) {
  check(d.counts.health === 0 && d.counts.sockets === 0 && d.counts.errors === 0, 'fallback');
  check(equal(d.control, d.views[0]), 'control changed');
  const connection = client => frames(client).find(m => m.type === 'HelloAck')?.payload.connection_id;
  const a = indexTransport(d.first.lines, d.first.pid, d.run,
    { C1: connection(d.clients[0]), C2: connection(d.clients[1]) });
  const b = indexTransport(d.second.lines, d.second.pid, d.run,
    { C3: connection(d.old), C4: connection(d.exit), C5: connection(d.teammate) });
  check(a.connections.length === 2 && b.connections.length === 3 && a.id !== b.id && a.port === b.port &&
    a.port === 4433, 'generations');
  const resources = roomShutdown(d.first.lines, { initial: 0, rooms: 1, connections: 2, cache: 5 }, d.format);
  const restartResources = roomShutdown(d.second.lines, { initial: 0, rooms: 1, connections: 1, cache: 3 }, d.format);
  const [host, peer] = d.clients;
  summary(d.offline, d.run, 'failed');
  check(!frames(d.offline).length && !events(d.offline, 'sent').length, 'offline');
  for (const c of [host, peer, d.exit]) summary(c, d.run, 'closed');
  for (const c of [d.old, d.current, d.teammate, d.after]) summary(c, d.run, 'ready');
  const all = [host, peer, d.old, d.current, d.teammate];
  check(new Set([...all, d.offline].map(c => c.trace)).size === 6 &&
    new Set(all.map(c => frames(c)[0].payload.connection_id)).size === 5, 'reused identity');
  const tables = d.clients.map((c, i) => session(c, a, 'C' + (i + 1)));
  d.views.forEach((pair, i) => {
    paired(pair, 5 + i);
    check(pair.every((s, j) => s.room_id === d.views[0][j].room_id &&
      s.battle_id === d.views[0][j].battle_id && s.viewer_player_id === d.views[0][j].viewer_player_id), 'view scope');
  });
  const shutdowns = d.clients.map((c, i) => shutdown(c, d.views[2][i], d.end[i], tables[i]));
  const old = session(d.old, b, 'C3');
  old.steps = shutdownSteps(d.second.lines, binding(d.old, b).session);
  const rejected = frames(d.old).at(-1);
  check(events(d.old, 'sent').at(-1).data.payload.target_room_id === d.views[0][0].room_id &&
    rejected.type === 'JoinRoomResult' && rejected.payload.status === 'rejected' &&
    rejected.payload.code === 'ROOM_NOT_FOUND' && !rejected.payload.snapshot, 'old room');
  paired(d.opening, 5);
  check(d.opening[0].room_id !== d.views[0][0].room_id && equal(d.opening, d.cancelled) &&
    equal(d.current.rows, d.after.rows) && equal(d.current.rows, d.exit.rows.slice(0, d.current.rows.length)) &&
    d.current.trace === d.after.trace &&
    d.exit.trace === d.current.trace && !d.current.summary.traces.length &&
    !d.current.rows.some(r => r.event === 'animation'), 'cancel or stale summary');
  const exit = session(d.exit, b, 'C4');
  const leave = one(events(d.exit, 'sent'), r => r.data.type === 'LeaveRoom', 'leave');
  const receipt = frames(d.exit).at(-1);
  check(leave.data.room_id === d.opening[0].room_id && receipt.command_id === leave.data.command_id &&
    receipt.type === 'LeaveRoomResult' && receipt.payload.status === 'applied' && d.elapsed <= 3000 &&
    binding(d.teammate, b) && equal(frames(d.teammate).at(-1).payload.snapshot, d.opening[1]), 'exit');
  return { offline: 'failed', control_unchanged: true, resources, sessions: [...tables, old, exit],
    transport: { I1: transport(a, d.clients, 1), I2: transport(b, [d.old, d.exit, d.teammate], 3) },
    plays: plays(d, a, tables),
    shutdown: shutdowns, restart: { same_port: true, new_instance: true, old_room: 'ROOM_NOT_FOUND',
      new_summary: true, resources: restartResources }, exit: { cancel_kept_game: true, leave_ms: d.elapsed, receipt: 'applied' } };
}

export function negatives(data) {
  const checks = {
    missingHost: d => removeNotice(d.clients[0]),
    missingPeer: d => removeNotice(d.clients[1]),
    duplicate: d => d.clients[0].rows.push(events(d.clients[0], 'decoded').at(-1)),
    earlyFIN: d => {
      const rows = d.clients[1].rows;
      const [fin] = rows.splice(rows.findIndex(r => r.event === 'fin'), 1);
      rows.splice(rows.findIndex(r => r.data?.type === 'RoomClosed'), 0, fin);
    },
    missingFIN: d => { d.clients[0].rows = d.clients[0].rows.filter(r => r.event !== 'fin'); },
    duplicateCallback: d => d.clients[0].rows.push(single(d.clients[0], 'callback')),
    stale: d => { d.current.summary.connection.trace_id = d.clients[0].trace; },
    staleReceipt: d => { frames(d.exit).at(-1).server_instance_id = frames(d.clients[0])[0].server_instance_id; },
    wrongConnection: d => { frames(d.clients[1])[0].payload.connection_id = frames(d.clients[0])[0].payload.connection_id; },
    wrongSequence: d => { frames(d.clients[0]).at(-1).message_seq++; },
    noReplacement: d => { d.clients[0].rows = d.clients[0].rows.filter(r => r.event !== 'replace'); },
    lostSend: d => { d.clients[0].rows = d.clients[0].rows.filter(r => r.data?.type !== 'PlayCard'); },
    lostPush: d => { d.clients[1].rows = d.clients[1].rows.filter(r => r.data?.payload?.reason !== 'card_played'); },
    crossRun: d => { d.clients[1].run = 'another'; },
    crossPeer: d => { d.end.reverse(); },
    duplicateAnimation: d => d.clients[0].rows.push(events(d.clients[0], 'animation')[0]),
    lostDecision: d => { d.first.lines = d.first.lines.filter(l => !l.startsWith('event=room_decided')); },
    lostUDP: d => { d.first.lines = d.first.lines.filter(l => !l.includes(' event=udp ')); },
    lostWrite: d => { d.first.lines = d.first.lines.filter(l => !l.includes(' event=written ')); },
    lostServerFIN: d => { d.first.lines = d.first.lines.filter(l => !l.includes(' event=fin ')); },
  };
  function removeNotice(c) { c.rows = c.rows.filter(r => r.data?.type !== 'RoomClosed'); }
  for (const [name, change] of Object.entries(checks)) {
    const copy = structuredClone(data);
    change(copy);
    let rejected = false;
    try { assess(copy); } catch (error) {
      rejected = /^(B163: |S6 evidence: )/.test(error.message);
      if (name === 'lostUDP') {
        const summary = JSON.parse(error.message.slice(error.message.indexOf('{')));
        check(['C1', 'C2'].every(alias => summary.clients.some(c => c.client === alias && c.udp === null &&
          c.fin < c.disconnected && c.disconnected < c.closed)), 'missing UDP diagnostic');
      }
    }
    check(rejected, 'negative ' + name);
  }
  const dirty = structuredClone(data);
  dirty.clients[0].summary.traces[0].secret = 'PRIVATE_TEST';
  dirty.clients[1].rows.at(-1).secret = 'PRIVATE_TEST';
  check(equal(assess(data), assess(dirty)), 'projection');
  return [...Object.keys(checks), 'sensitiveFieldsOmitted'];
}
