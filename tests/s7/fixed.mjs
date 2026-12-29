// Real controls and exports on the two fixed-room pages. Keep the session
// probes in run.mjs independent: they also exercise non-UI negative cases.
import { isDeepStrictEqual as equal } from 'node:util';
import { createLauncher } from '../../server/experiments/launcher.mjs';
import { labCerts } from '../../prototypes/quic-echo/serve.mjs';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { project } from '../a-acceptance/trace.mjs';
import { revision } from '../s5/evidence.mjs';
import { capture, observe, view } from '../s6/page-observer.mjs';
import { paired, shutdown } from '../s6/page-check.mjs';
import { roomShutdown } from '../room-shutdown.mjs';
import { check, released, save, wireFor } from './check.mjs';

const candidate = revision('.');
let stage, alias;
async function exercise(browser, scenario, inspect) {
  const { expect } = await import('@playwright/test');
  const { playOne } = await import('../e2e/actions.mjs');
  const { correlate } = await import('./business.mjs');
  const duplicate = scenario === 'duplicate_request';
  const lines = [];
  const launcher = createLauncher((key, line) => { alias = key; lines.push(line); });
  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(12000);
  try {
    stage = 'start';
    const run = await launcher.start(scenario);
    const counts = await observe(ctx, '.', run.alias, run.origin, { traces: true });
    const pages = [await ctx.newPage(), await ctx.newPage()];
    const [host, peer] = pages;
    stage = 'fixed join';
    for (const p of pages) {
      await p.goto(run.origin);
      const badge = '独立实验 · ' + (duplicate ? '重复请求' : '数值伪造') + ' · RUN ' + run.run_id.slice(0, 8).toUpperCase();
      await expect(p.locator('#experiment-badge')).toHaveText(badge);
      await p.click('[data-scene="normal"]');
      await expect(p.locator('#notice-text')).toContainText('不能在本页切换场景');
      await p.click(p === host ? '#room-button' : '#quick-start');
      await expect(p.locator('#room-id-input')).toHaveValue(run.experiment.room_id);
      await p.fill('#player-name', p === host ? '甲' : '乙');
      await p.click('#room-form button[type=submit]');
      await p.waitForFunction(() => window.b16.sessions.at(-1)?.rows.some(r =>
        r.event === 'delivered' && r.data.type === 'JoinRoomResult'));
    }
    async function pair(rev) {
      const snapshots = await Promise.all(pages.map(async p => {
        await expect.poll(async () => {
          const state = await view(p);
          return state.connected && !state.busy && state.snapshot?.revision === rev;
        }).toBe(true);
        return (await view(p)).snapshot;
      }));
      paired(snapshots, rev);
      check(snapshots[0].room_id === run.experiment.room_id && snapshots[0].experiment_run_id === run.run_id,
        'room scope');
      return snapshots;
    }
    const opening = await pair(5);
    const count = name => host.evaluate(name =>
      window.b16.sessions.at(-1).rows.filter(r => r.event === name).length, name);
    const fields = ['damage', 'energy', 'hp'];
    if (!duplicate) {
      for (const [i, field] of fields.entries()) {
        stage = field;
        await host.selectOption('#forged-field', field);
        await host.click('#run-forged');
        await host.waitForFunction(n => {
          const rows = window.b16.sessions.at(-1).rows;
          const sync = rows.filter(r => r.event === 'sent' && r.data.type === 'SyncState');
          return sync.length === n && rows.some(r => r.event === 'delivered' &&
            r.data.command_id === sync.at(-1).data.command_id && r.data.payload.snapshot?.revision === 5);
        }, i + 1);
        check(equal(opening, await pair(5)), 'sync changed state');
        if (field === 'hp') await inspect?.(host, run);
      }
    }
    stage = 'play';
    check(await playOne(host), 'legal play');
    const last = await pair(6);
    const metrics = ([s]) => [s.revision, s.players[0].energy, s.enemy.hp, s.self_hand.length];
    const states = [metrics(opening), metrics(last)];
    check(equal(states, [[5, 3, 60, 5], [6, 2, 54, 4]]), 'fixed play metrics');
    if (duplicate) {
      stage = 'pause and replay';
      await expect.poll(() => count('animation')).toBe(1);
      const before = await count('sent');
      await host.click('#pause-animation');
      await expect(host.locator('#pause-animation')).toHaveAttribute('aria-label', '继续动画');
      await host.click('#replay-animation');
      await expect.poll(() => count('animation')).toBe(2);
      check(await count('sent') === before && equal(last, await pair(6)), 'replay sent or changed state');
      stage = 'resend';
      await host.click('#run-duplicate');
      await host.waitForFunction(() => window.b16.sessions.at(-1).rows.some(r =>
        r.event === 'delivered' && r.data.payload.status === 'duplicate'));
      check(await count('sent') === before + 1 && equal(last, await pair(6)), 'resend');
      await inspect?.(host, run);
    }
    stage = 'shutdown';
    await launcher.stop();
    const lifecycle = await run.closed;
    check(lifecycle.expected, 'exit');
    await released(run);
    for (const p of pages) await expect(p.locator('#phase-pill')).toHaveText('连接已断开');
    const resources = roomShutdown(lines, { initial: 1, rooms: 1, connections: 2, cache: 1 });
    const wire = wireFor(run, lines);
    check(wire.connections.length === 2 && !Object.values(counts).some(Boolean), 'fallback');
    const report = [];
    let projection;
    for (const [i, p] of pages.entries()) {
      stage = 'receipt ' + i;
      const client = await capture(p);
      const values = name => client.rows.filter(r => r.event === name).map(r => r.data);
      const sent = values('sent'), received = values('delivered');
      const traces = [...new Map(values('trace').map(t => [t.attempt_id, t])).values()];
      const hello = received[0].payload, join = sent[1].payload;
      check(hello.scenario === scenario && hello.experiment_run_id === run.run_id && join.mode === 'join' &&
        join.target_room_id === run.experiment.room_id && join.experiment_run_id === run.run_id &&
        equal(received, values('decoded')), 'session binding');
      const table = correlate(wire, lines, { sent, received, traces }, i);
      const c = wire.connections.find(c => c.connection_id === hello.connection_id);
      const delivery = name => client.rows.findIndex(r => r.event === name && r.data.type === 'RoomClosed') + 1;
      const final = c.pushes.at(-1);
      check(final.code === 'RoomClosed' && delivery('decoded') > 0 && delivery('decoded') < delivery('delivered'),
        'room closed');
      const notice = shutdown(client, last[i], await view(p), { alias: table.alias, server_fin: c.fin,
        messages: [{ type: final.code, queued: final.queued, written: final.written, revision: last[i].revision,
          decoded: delivery('decoded'), delivered: delivery('delivered') }] });
      report.push({ ...table, notice });
      if (p === peer) {
        check(sent.length === 2 && received.filter(m => m.payload.reason === 'card_played').length === 1, 'peer');
        continue;
      }
      stage = 'page export';
      projection = project(client.summary);
      const expected = duplicate ? ['applied', 'duplicate'] : ['rejected', 'rejected', 'rejected', 'applied'];
      const plays = sent.filter(m => m.type === 'PlayCard');
      check(!projection.diagnosticOnly && !projection.sensitiveFindings && projection.scenario === scenario &&
        equal(projection.rows.map(r => r.status), expected) && plays.length === expected.length &&
        client.summary.traces.every((t, j) => t.command_id === plays[j].command_id &&
          t.attempt_id === traces.filter(x => x.request_type === 'PlayCard')[j].attempt_id), 'export binding');
      if (duplicate) check(sent.length === 4 && equal(plays[0], plays[1]), 'changed resend');
      else check(sent.length === 9 && fields.every((field, j) => plays[j].payload[field] === 9999 &&
        table.attempts[2 + 2 * j].result === 'UNKNOWN_FIELD' && sent[3 + 2 * j].type === 'SyncState'), 'fields');
    }
    await save(alias, { candidate, firefox: browser.version(), lifecycle, resources, counts, projection, states, report,
      ...(duplicate ? { replay_sends: 0 } : { synchronized: fields }) });
    console.log(scenario, alias, projection.rows.length, 'attempts, 1 commit, both FIN');
  } finally { await Promise.all([launcher.stop(), ctx.close()]); }
}

try {
  await withFirefox(async browser => {
    if (process.argv.includes('--review')) {
      stage = 'review';
      const { review } = await import('./review.mjs');
      return review(browser, candidate, exercise);
    }
    for (const scenario of ['duplicate_request', 'forged_value']) await exercise(browser, scenario);
  }, { dir: labCerts });
} catch (error) {
  console.error('Fixed page failed', stage, error.message.match(/B17-[0-9a-f]{20}/)?.[0] ?? alias,
    /^(S7: |B163: |Room evidence: )/.test(error.message) ? error.message : error.name,
    error.stack?.match(/(?:fixed|review|page).mjs:\d+/)?.[0]);
  process.exitCode = 1;
}
