// This collector sees the private test pipe only. Keep UUIDs, PIDs, ports and
// endpoint addresses out of returned objects, diagnostics and persisted files.
import { parseObservation, uuid } from '../../prototypes/quic-echo/evidence/records.mjs';
import { traceIndex } from '../../prototypes/quic-echo/evidence/trace-index.mjs';
import { collect } from '../s5/real-evidence.mjs';
import { roomShutdown } from '../room-shutdown.mjs';

function check(ok, reason) {
  if (!ok) throw new Error('S6 evidence: ' + reason);
}
function one(rows, event) {
  const matches = rows.filter(r => r.event === event);
  check(matches.length === 1, 'missing or duplicate ' + event);
  return matches[0];
}

// Each generation owns a fresh alias namespace, even when the port, process,
// session number, or client alias is reused. Never match by elapsed time.
function links(lines, id) {
  const aliases = new Map(), seen = new Set();
  for (const line of lines.filter(l => l.startsWith('b16_link='))) {
    const [alias, ...keys] = line.slice(9).split(' ');
    const raw = keys.pop();
    check(uuid(raw) && !aliases.has(raw) && !seen.has(alias), 'invalid alias table');
    check(/^C[1-9]\d*$/.test(alias) ? keys.length === 1 && keys[0] === id :
      /^[QR][1-9]\d*$/.test(alias) && keys.length === 0, 'wrong instance or command');
    aliases.set(raw, alias);
    seen.add(alias);
  }
  return aliases;
}

// Resolve the session from this generation's HelloAck. Only export fixed
// phases from this process and this session, never the raw pipe.
export function shutdownSteps(lines, session) {
  const steps = [];
  for (const line of lines) {
    const match = /^session_phase=(\d+) (waiting_join|waiting_output|input_eof|input_reset|unjoined_stop|fin_pending|stop_ready|drain_start|drain_limit)$/.exec(line);
    if (match) {
      const global = ['stop_ready', 'drain_start', 'drain_limit'].includes(match[2]);
      if (match[1] === (global ? '0' : String(session))) steps.push(match[2]);
    }
    const event = /^session=(\d+) event=(written|fin|disconnected|udp|closed)\b/.exec(line);
    if (event && Number(event[1]) === session) steps.push(event[2]);
  }
  return steps;
}

export function indexTransport(lines, pid, run, pageConnections) {
  const rows = lines.filter(l => /^(session=|event=(?!room_))/.test(l)).map(parseObservation);
  const index = traceIndex(run, { room: true });
  for (const row of rows) index.add({ ...row, event: 'rust', pid, run_id: run });
  const summary = index.finish();
  if (summary.coverage !== 'complete' || summary.failures) {
    // Use the same connection as the page's HelloAck, never session order.
    // Keep only local row numbers. A missing observation is not a zero count.
    const diagnostic = pageConnections && {
      cancelled: rows.find(r => r.observation === 'drained')?.cancelled ?? null,
      clients: summary.connections.map(c => {
        const key = Object.keys(pageConnections).find(k => c.connection_id && pageConnections[k] === c.connection_id);
        return { client: /^C[1-5]$/.test(key) ? key : null, fin: c.fin ?? null,
          ...(key === 'C3' && { steps: shutdownSteps(lines, c.session) }),
          disconnected: c.disconnected ?? null, udp: c.udp ?? null, closed: c.closed ?? null };
      }),
    };
    check(false, 'transport gaps ' + summary.gaps.join(',') + (diagnostic ? ' ' + JSON.stringify(diagnostic) : ''));
  }
  function single(name) {
    const hits = rows.filter(r => r.observation === name);
    check(hits.length === 1, 'missing or duplicate ' + name);
    return hits[0];
  }
  const id = single('instance').server_instance_id;
  const port = summary.connections[0].port;
  const drain = single('drained');
  const ready = single('ready'), idle = single('endpoint_idle');
  check(single('policy').early_data === 0 && drain.cancelled === 0 && !idle.timeout &&
    rows.indexOf(drain) < rows.indexOf(idle) && single('stopped') === rows.at(-1), 'startup or drain');
  check(lines.includes('event=ready url=https://localhost:' + port + '/game'), 'ready port');
  for (const c of summary.connections) {
    check(c.server_instance_id === id && c.port === port && c.incoming > rows.indexOf(ready) + 1 && c.incoming < c.accepted &&
      c.closed <= rows.indexOf(drain), 'connection scope');
  }
  return { id, port, drain, rows, connections: summary.connections };
}

export function transportTable(wire, aliases) {
  return wire.rows.map((r, i) => {
    const id = r.connection_id ?? wire.connections.find(c => c.session === r.session)?.connection_id;
    return { order: i + 1, event: r.observation, connection: aliases.get(id),
      command: aliases.get(r.command_id), write_seq: r.write_seq, code: r.code, result: r.result,
      alpn: r.alpn, early: r.early, early_data: r.early_data, cancelled: r.cancelled, timeout: r.timeout };
  });
}

const frames = new Set(['HelloAck', 'JoinRoomResult', 'CommandResult', 'StateUpdate', 'RoomClosed']);
function correlate(c, wire, aliases, observations, restarted) {
  const connection = aliases.get(c.connection_id);
  check(/^C[12]$/.test(connection), 'missing connection');
  const client = observations.filter(r => r.connection === connection);
  const receipts = client.filter(r => frames.has(r.event));
  const outputs = c.requests.concat(c.pushes ?? []).sort((a, b) => a.write_seq - b.write_seq);
  check(outputs.length === receipts.length && c.requests.length >= 2, 'receipt count');
  const messages = [], commands = new Set();
  for (const [i, out] of outputs.entries()) {
    const r = receipts[i];
    const command = out.command_id === null ? null : aliases.get(out.command_id);
    check((command === null || /^Q[1-9]\d*$/.test(command)) && (r.command ?? null) === command &&
      r.event === out.code && r.seq === out.message_seq && r.seq === i + 1 &&
      !wire[out.queued - 1].fatal && out.queued < out.written && out.written < c.fin, 'receipt binding');
    const message = { type: r.event, command, write_seq: out.write_seq, message_seq: r.seq,
      queued: out.queued, written: out.written, received: r.order, revision: r.revision, battle: r.battle };
    messages.push(message);
    if (r.revision !== undefined) {
      check(r.room === (restarted ? 'R2' : 'R1') &&
        r.battle === (r.revision >= 5 ? 'B1' : undefined), 'room or battle');
    }
    if (command === null) {
      check(['joined','ready','battle_started','card_played','server_shutdown'].includes(r.reason),
        'unexpected push');
      message.reason = r.reason;
      continue;
    }
    check(!commands.has(command) && out.result === 'passed' && c.stream < out.decode &&
      out.decode < out.queued && r.attempt === 1, 'ambiguous or failed decode');
    commands.add(command);
    message.decode = out.decode;
    if (i === 0) {
      check(r.event === 'HelloAck', 'missing HelloAck');
      continue;
    }
    const flow = client.filter(row => row.command === command);
    const writing = one(flow, 'writing'), sent = one(flow, 'sent');
    const handler = one(flow, 'HandlerCalled'), enqueue = one(flow, 'Enqueued'), dequeue = one(flow, 'Dequeued');
    check(flow.every(row => row.attempt === 1) && writing.order < sent.order && sent.order < r.order &&
      writing.order < handler.order && handler.order < enqueue.order && enqueue.order < dequeue.order &&
      dequeue.order < r.order && writing.order > receipts[i-1].order, 'request order');
    check(['JoinRoom','SetReady','StartBattle','PlayCard'].includes(writing.action), 'unknown action');
    Object.assign(message, { action: writing.action, attempt: sent.attempt, send_seq: commands.size, sent: sent.order,
      enqueued: enqueue.order, dequeued: dequeue.order });
    if (r.event === 'CommandResult') {
      const decision = one(flow, 'Decided');
      check(decision.order > dequeue.order && decision.order < r.order && decision.status === 'applied' &&
        r.status === 'applied' && r.commits === 1 && flow.length === 7, 'missing or extra commit');
      Object.assign(message, { decided: decision.order, status: r.status, commits: r.commits });
    } else {
      const old = restarted && i === 1;
      check(r.event === 'JoinRoomResult' && flow.length === 6 && r.status === (old ? 'rejected' : 'applied') &&
        (old ? r.code === 'ROOM_NOT_FOUND' && r.revision === undefined : !r.code), 'admission');
      Object.assign(message, { status: r.status, code: r.code });
    }
  }
  const fin = one(client, 'FIN'), callback = one(client, 'Disconnected'), notice = one(client, 'RoomClosed');
  check(notice === receipts.at(-1) && notice.reason === 'server_shutdown' && !notice.command &&
    notice.order < fin.order && fin.seq === notice.seq && notice.revision === receipts.at(-2).revision &&
    wire[c.fin - 1].write_seq === outputs.length, 'invalid shutdown');
  check(client.length === receipts.length + 2 + (commands.size - 1) * 5 +
    messages.filter(m => m.decided).length, 'extraneous client events');
  const { rx, tx, rx_bytes, tx_bytes } = wire[c.udp - 1];
  return { connection, accepted: c.accepted, stream: c.stream, messages,
    udp: { order: c.udp, rx, tx, rx_bytes, tx_bytes }, server_fin: c.fin,
    client_fin: fin.order, callback: callback.order, disconnected: c.disconnected, closed: c.closed };
}

function generation(source, pid, run, restarted, format) {
  const lines = source.split(/\r?\n/);
  const wire = indexTransport(lines, pid, run);
  const aliases = links(lines, wire.id);
  const { observations, metrics, ready: roomInitialized } = collect(source, (raw, alias) =>
    check(aliases.get(raw) === alias, 'room binding'));
  const count = restarted ? 1 : 2;
  check(roomInitialized && wire.connections.length === count && aliases.size === (restarted ? 6 : 12) &&
    [...aliases.values()].includes(restarted ? 'R2' : 'R1') &&
    observations.every(r => r.connection === 'C1' || (!restarted && r.connection === 'C2')), 'client count');
  const connections = wire.connections.map(c => correlate(c, wire.rows, aliases, observations, restarted))
    .sort((a,b) => a.connection.localeCompare(b.connection));
  const { initial, active, final } = metrics;
  check(initial && active && final && Object.values(initial).every(v => v === 0) &&
    active.rooms === 1 && active.bindings === count && active.decided === (restarted ? 0 : 5) &&
    final.decided === active.decided && final.enqueued === (restarted ? 2 : 7) &&
    final.enqueued === final.dequeued && !final.rooms && !final.bindings && !final.cache_entries &&
    !final.ai_tasks, 'resource counts');
  const resources = roomShutdown(lines, { initial: 0, rooms: 1, connections: count, cache: active.cache_entries }, format);
  // Order numbers point into two independent lists. No cross-clock comparison.
  const transport = transportTable(wire, aliases);
  const application = observations.map(({ order, event, connection, command, attempt, room,
    battle, seq, revision, commits }) => ({ order, event, connection, command, attempt, room,
    battle, message_seq: frames.has(event) ? seq : undefined, revision, commits }));
  return { id: wire.id, port: wire.port, summary: { instance: restarted ? 'I2' : 'I1',
    room: restarted ? 'R2' : 'R1', connections, metrics, resources, drain_ms: wire.drain.elapsed_ms,
    transport, application } };
}

export function summarize(stdout, pid, run, format) {
  const parts = stdout.split(/^b16_generation=(\d+) run=(B16-[0-9a-f]{20})\r?$/m);
  check(parts.length === 7 && parts[1] === '0' && parts[4] === '1' && parts[2] === run &&
    parts[5] === run, 'generation boundaries');
  const first = generation(parts[3], pid, run, false, format);
  const next = generation(parts[6], pid, run, true, format);
  check(first.id !== next.id && first.port === next.port, 'restart identity');
  const [a,b] = first.summary.connections;
  const [fresh] = next.summary.connections;
  const actions = c => c.messages.filter(m => m.action).map(m => m.action).join();
  check(a.connection === 'C1' && b.connection === 'C2' && fresh.connection === 'C1' &&
    actions(a) === 'JoinRoom,SetReady,StartBattle,PlayCard,PlayCard' && actions(b) === 'JoinRoom,SetReady' &&
    actions(fresh) === 'JoinRoom,JoinRoom' && fresh.messages[1].code === 'ROOM_NOT_FOUND', 'request coverage');
  for (const [c, revisions] of [[a,'1,2,3,4,5,6,7,7'],[b,'2,3,4,5,6,7,7'],[fresh,',1,1']]) {
    check(c.messages.slice(1).map(m => m.revision).join() === revisions, 'revision sequence');
  }
  const plays = a.messages.filter(m => m.action === 'PlayCard');
  const pushes = b.messages.filter(m => m.reason === 'card_played');
  check(plays.length === 2 && pushes.length === 2 && plays.every((m,i) =>
    m.type === 'CommandResult' && pushes[i].type === 'StateUpdate' && pushes[i].revision === m.revision &&
    pushes[i].received > m.received && (!i || pushes[i-1].received < m.sent)), 'play or peer push');
  return [first.summary, next.summary];
}
