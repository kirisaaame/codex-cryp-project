import { expect } from '@playwright/test';
import { isDeepStrictEqual as equal } from 'node:util';
import { check, wireFor } from './check.mjs';
import { paired } from '../s6/page-check.mjs';
import { roomShutdown } from '../room-shutdown.mjs';

// Exercise the session API directly for cases outside the fixed UI, e.g.
// mismatched identities. fixed.mjs also drives the actual page controls.
async function connect(page, run, requested) {
  await page.goto(run.origin);
  return page.evaluate(async ({ instance, requested }) => {
    const { experiment } = await import('/transport/endpoint.mjs');
    const { createSession } = await import('/transport/session.mjs');
    const { openWebTransport } = await import('/transport/webtransport.mjs');
    const received = [], sent = [], traces = new Map();
    const session = createSession(callbacks => {
      const transport = openWebTransport(callbacks);
      return { ...transport, async send(text) {
        await transport.send(text);
        sent.push(JSON.parse(text));
      } };
    }, {
      onMessage(m) { received.push(m); },
      onActivity() {}, onClose() {}, onError() {},
      onTrace(t) { if (t.attempt_id) traces.set(t.attempt_id, t); },
    });
    window.testRoom = { received, sent, session, traces };
    await session.connect();
    const hello = received[0];
    if (hello.server_instance_id !== instance || hello.payload.scenario !== experiment.scenario ||
      hello.payload.experiment_run_id !== experiment.experiment_run_id) throw new Error('wrong HelloAck');
    const target = experiment.room_id;
    const join = session.command('JoinRoom', null, { mode: target ? 'join' : 'create',
      display_name: '联调', target_room_id: target, experiment_run_id: requested });
    return (await session.request(join)).payload;
  }, { instance: run.instance, requested });
}

async function action(page, type, data = {}) {
  return page.evaluate(async ({ type, data }) => {
    const { received, session } = window.testRoom;
    const s = received.findLast(m => m.payload.snapshot).payload.snapshot;
    if (type === 'snapshot') return s;
    const card = data.card ? s.self_hand.find(c => c.definition_id === data.card) : s.self_hand[0];
    const guard = ['iron_guard', 'field_mend'].includes(data.foreign?.definition_id ?? card?.definition_id);
    const target = guard ? { kind: 'self', entity_id: s.viewer_player_id } :
      { kind: 'enemy', entity_id: s.enemy.entity_id };
    const cmd = data.repeat ?? session.command(type, s, type === 'PlayCard' ?
      { card_instance_id: data.foreign?.card_instance_id ?? card.card_instance_id, target } : {});
    if (data.old) cmd.round--;
    if (data.extra) cmd.payload[data.extra] = 9999;
    if (data.conflict) cmd.payload.target = { kind: 'self', entity_id: s.viewer_player_id };
    const message = data.reverse ? Object.fromEntries(Object.entries(cmd).reverse()) : cmd;
    const reply = await session.request(message);
    return { cmd, ...reply.payload, type: reply.type };
  }, { type, data });
}

const snapshot = page => action(page, 'snapshot');
const play = (page, data) => action(page, 'PlayCard', data);
const stats = s => [s.revision, s.players[0].energy, s.enemy.hp, s.self_hand.length];
function commits(reply) {
  return reply.events.filter(e => e.node === 'state_commit' && e.source === 'server_runtime').length;
}
function rejected(reply, code, before) {
  check(reply.status === 'rejected' && reply.code === code && !commits(reply) && equal(reply.snapshot, before), code);
}
async function pushes(page, count) {
  await expect.poll(() => page.evaluate(() => window.testRoom.received
    .filter(m => m.payload.reason === 'card_played').length)).toBe(count);
}

async function rounds(a, b) {
  check((await action(a, 'EndTurn')).status === 'applied', 'end A');
  check((await action(b, 'EndTurn')).status === 'applied', 'end B');
  await expect.poll(async () => (await snapshot(a)).round).toBe(2);
  return snapshot(a);
}

async function duplicate(a, b, before) {
  const first = await play(a, { card: 'spark_strike' });
  check(first.status === 'applied' && commits(first) === 1 && equal(stats(first.snapshot), [6, 2, 54, 4]), 'first');
  await pushes(b, 1);
  async function repeat(current, reverse = false) {
    const r = await play(a, { repeat: first.cmd, reverse });
    check(r.status === 'duplicate' && r.code === 'DUPLICATE_COMMAND' && r.original.status === 'applied' &&
      r.original.committed_revision === 6 && !commits(r) && equal(current, r.snapshot) &&
      r.events.some(e => e.node === 'dedup' && e.outcome === 'info' && e.source === 'server_runtime'), 'duplicate');
    return r.snapshot;
  }
  const again = await repeat(first.snapshot);
  const replayed = await a.evaluate(async () => {
    const { replayTrace } = await import('/transport/trace.mjs');
    const { traces, sent } = window.testRoom;
    const latest = [...traces.values()].at(-1);
    const writes = sent.length, steps = [];
    replayTrace(latest, step => steps.push(step));
    return writes === sent.length && steps.length === latest.steps.length && steps.every((s, i) => s === latest.steps[i]);
  });
  check(replayed, 'local replay');
  for (let i = 0; i < 20; ++i) await repeat(first.snapshot);
  await repeat(first.snapshot, true);
  rejected(await play(a, { repeat: first.cmd, conflict: true }), 'COMMAND_ID_CONFLICT', first.snapshot);
  await repeat(first.snapshot);
  await pushes(b, 1);
  const guard = await play(a, { card: 'iron_guard' });
  check(guard.status === 'applied', 'guard');
  const denied = await play(a, { card: 'heavy_pulse' });
  rejected(denied, 'INSUFFICIENT_ENERGY', guard.snapshot);
  const next = await rounds(a, b);
  check(next.players[0].energy === 3, 'restored energy');
  await repeat(next);
  const old = await play(a, { repeat: denied.cmd });
  check(old.status === 'duplicate' && old.original.status === 'rejected' &&
    old.original.code === 'INSUFFICIENT_ENERGY' && equal(old.snapshot, next), 'cached rejection');
  return { samples: [before, first.snapshot, again].map(stats), repeats: 21, replayed, originalRevision: 6,
    currentRevision: next.revision, conflict: 'COMMAND_ID_CONFLICT', cached: 'INSUFFICIENT_ENERGY' };
}

async function forged(a, b, before) {
  const peer = await snapshot(b);
  for (const extra of ['damage', 'energy', 'hp']) {
    const r = await play(a, { card: 'spark_strike', extra });
    check(r.type === 'ProtocolError' && r.code === 'UNKNOWN_FIELD' &&
      r.events.some(e => e.node === 'decode' && e.outcome === 'rejected' && e.source === 'server_runtime'),
    'decode ' + extra);
    const sync = await action(a, 'SyncState');
    check(equal(sync.snapshot, before) && equal(await snapshot(b), peer), 'unchanged ' + extra);
  }
  const good = await play(a, { card: 'spark_strike' });
  check(good.status === 'applied' && commits(good) === 1 && equal(stats(good.snapshot), [6, 2, 54, 4]), 'legal recovery');
  await pushes(b, 1);
  paired([good.snapshot, await snapshot(b)], 6);
  return { fields: ['damage', 'energy', 'hp'], errors: 3, sync: 3, samples: [before, good.snapshot].map(stats) };
}

async function rules(a, b) {
  const next = await rounds(a, b);
  rejected(await play(a, { old: true }), 'ROUND_MISMATCH', next);
  rejected(await play(a, { foreign: (await snapshot(b)).self_hand[0] }), 'CARD_NOT_OWNED', next);
  const end = await action(a, 'EndTurn');
  check(end.status === 'applied', 'end');
  rejected(await play(a), 'ALREADY_ENDED', end.snapshot);
  return { codes: ['ROUND_MISMATCH', 'CARD_NOT_OWNED', 'ALREADY_ENDED'] };
}

export function correlate(wire, lines, { received, sent, traces }, index) {
  const c = wire.connections.find(c => c.connection_id === received[0].payload.connection_id);
  const outputs = c.requests.concat(c.pushes ?? []).sort((a, b) => a.write_seq - b.write_seq);
  check(sent.length === c.requests.length && received.length === outputs.length && traces.length === sent.length,
    'client counts');
  const ids = new Map();
  const attempts = c.requests.map((req, i) => {
    const cmd = sent[i], id = cmd.command_id;
    if (!ids.has(id)) ids.set(id, 'Q' + (ids.size + 1));
    const receipt = received[req.message_seq - 1];
    check(req.command_id === id && traces[i].command_id === id && receipt.command_id === id &&
      req.decode < req.queued && req.queued < req.written &&
      (i === 0 || c.requests[i - 1].written < req.decode) &&
      traces[i].steps.filter(e => e.node === 'transport_send' && e.outcome === 'passed').length === 1 &&
      traces[i].steps.some(e => e.node === 'receipt'), 'attempt binding');
    if (req.result === 'UNKNOWN_FIELD') {
      check(receipt.payload.code === 'UNKNOWN_FIELD' && !lines.some(l => /^event=room_/.test(l) && l.includes(id)) &&
        sent[i + 1]?.type === (cmd.type === 'JoinRoom' ? 'JoinRoom' : 'SyncState') &&
        sent[i + 1]?.command_id !== id, 'decode exclusion');
    } else check(req.result === 'passed', 'decode');
    const node = receipt.payload.events?.at(-1)?.node;
    if (['PlayCard', 'EndTurn'].includes(cmd.type) && req.result === 'passed') {
      const verdict = receipt.payload;
      const { room_id, viewer_player_id } = verdict.snapshot;
      const status = { applied: 'Applied', duplicate: 'Duplicate', rejected: 'Rejected' }[verdict.status];
      const code = verdict.code === null ? 'None' : 'Some("' + verdict.code + '")';
      const marker = 'event=room_decided room_id=' + room_id + ' player_id=' + viewer_player_id +
        ' command_id=' + id + ' status=' + status + ' code=' + code;
      const ordinal = sent.slice(0, i).filter(x => x.command_id === id).length;
      const decisions = lines.filter(l => l.startsWith('event=room_decided ') && l.includes('command_id=' + id + ' '));
      check(decisions.length === sent.filter(x => x.command_id === id).length && decisions[ordinal] === marker,
        'decision binding');
      check(verdict.events.every(e => e.source === 'server_runtime'), 'runtime source');
    }
    check(!node || ['command_received', 'decode', 'authorize', 'dedup', 'rule_check', 'state_commit'].includes(node),
      'unknown stage');
    return { command: ids.get(id), attempt: i + 1, decode: req.decode, queued: req.queued,
      written: req.written, seq: req.message_seq, result: req.result, node };
  });
  for (const [i, out] of outputs.entries()) {
    const m = received[i];
    check(m.server_instance_id === wire.id && m.message_seq === i + 1 && out.write_seq === i + 1 &&
      out.message_seq === i + 1 && m.command_id === out.command_id &&
      (m.type === 'ProtocolError' ? m.payload.code : m.type) === out.code, 'sequence');
  }
  const joined = received.some(m => m.type === 'JoinRoomResult' && m.payload.status === 'applied');
  if (joined) check(received.at(-1).payload.reason === 'server_shutdown' && outputs.at(-1).written < c.fin, 'notice');
  else check(received.length === 2, 'rejected seat');
  return { alias: 'C' + (index + 1), joined, attempts, fin: c.fin, udp: c.udp };
}

export async function business(browser, run, lines, stop, oldRun, mode) {
  const ctx = await browser.newContext();
  const pages = [];
  async function seat(requested, valid) {
    const p = await ctx.newPage();
    pages.push(p);
    const r = await connect(p, run, requested);
    if (valid) {
      check(r.status === 'applied' && r.snapshot.scenario === run.scenario &&
        r.snapshot.room_id === run.experiment.room_id && r.snapshot.experiment_run_id === run.run_id, 'correct seat');
    } else {
      check(r.status === 'rejected' && r.code === 'EXPERIMENT_MISMATCH' && !r.snapshot && !r.player_id, 'mismatch');
      if (mode !== 'ordinary') await p.evaluate(() => window.testRoom.session.disconnect());
    }
    return p;
  }
  try {
    if (mode === 'ordinary') {
      const p = await seat(oldRun, false);
      const ok = await p.evaluate(async () => {
        const { session } = window.testRoom;
        const join = { mode: 'create', display_name: '联调', target_room_id: null, experiment_run_id: null };
        const invalid = await session.request(session.command('JoinRoom', null, { ...join, fixture: 'F-NORMAL' }));
        const valid = await session.request(session.command('JoinRoom', null, join));
        return invalid.type === 'ProtocolError' && invalid.payload.code === 'UNKNOWN_FIELD' &&
          valid.payload.status === 'applied' && valid.payload.snapshot.phase === 'Waiting' &&
          valid.payload.snapshot.scenario === 'normal' && valid.payload.snapshot.experiment_run_id === null;
      });
      check(ok, 'ordinary opening');
      await stop();
      await p.waitForFunction(() => window.testRoom.received.at(-1).type === 'RoomClosed');
      // Read the page before the finally block tears down its context.
      return await verify(1);
    } else {
      if (mode === 'duplicate') {
        await seat(null, false);
        await seat(oldRun, false);
      }
      const a = await seat(run.run_id, true), b = await seat(run.run_id, true);
      await a.waitForFunction(() => window.testRoom.received.some(r => r.payload.reason === 'joined'));
      const before = await snapshot(a);
      paired([before, await snapshot(b)], 5);
      check(equal(stats(before), [5, 3, 60, 5]), 'opening');
      const result = await ({ duplicate, forged, rules })[mode](a, b, before);
      await stop();
      for (const p of [a, b]) await p.waitForFunction(() => window.testRoom.received.at(-1).type === 'RoomClosed');
      return { ...result, ...await verify(2) };
    }
  } finally { await ctx.close(); }

  async function verify(count) {
    const cache = { ordinary: 0, duplicate: 5, forged: 1, rules: 6 }[mode];
    const resources = roomShutdown(lines, { initial: Number(mode !== 'ordinary'), rooms: 1, connections: count, cache });
    const wire = wireFor(run, lines);
    check(wire.connections.length === pages.length, 'session count');
    const clients = await Promise.all(pages.map(async (p, i) => correlate(wire, lines, await p.evaluate(() => {
      const { received, sent, traces } = window.testRoom;
      return { received, sent, traces: [...traces.values()] };
    }), i)));
    return { clients, resources };
  }
}
