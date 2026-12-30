// Run against a candidate checkout with a local sgl-room. All moves go through the UI.
// Read the existing view for comparisons only. Never export identifiers or player hands.
import { readFile } from 'node:fs/promises';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { serveStatic } from '../../server/static.mjs';
import { origin } from '../../server/loopback-https.mjs';

async function view(page) {
  return page.evaluate(async () => {
    const { state } = await import('/game/view.mjs');
    const s = state.snapshot;
    if (!s) return null;
    const { viewer_player_id, self_hand, ...publicState } = s;
    const me = s.players.find(p => p.player_id === viewer_player_id);
    return { room: s.room_id, battle: s.battle_id, generation: s.lobby_generation, phase: s.phase,
      revision: s.revision, round: s.round, viewer: viewer_player_id, cards: self_hand.map(c => c.card_instance_id),
      publicState, alive: !!me.hp, ended: me.ended_turn, bot: state.botPlayerId,
      connected: state.connected, busy: state.busy };
  });
}

async function traceSummary(page) {
  const download = page.waitForEvent('download');
  await page.click('#export-events');
  const file = await download;
  const data = JSON.parse(await readFile(await file.path(), 'utf8'));
  await file.delete();
  const { traces, connection } = data;
  return { plays: traces.length, distinctAttempts: new Set(traces.map(t => t.attempt_id)).size,
    linked: traces.filter(t => connection.trace_id && t.connection_trace_id === connection.trace_id).length,
    summaries: connection.events.filter(e => e.node === 'connection_start').length };
}

async function run(browser, kind) {
  const { expect } = await import('@playwright/test');
  const { playOne } = await import('../e2e/actions.mjs');
  const context = await browser.newContext();
  context.setDefaultTimeout(8000);
  const report = { kind, step: 'entry', sockets: 0, health: 0, errors: 0, plays: 0, ok: false };
  const check = value => { if (!value) throw new Error('Unexpected page observation'); };
  const ai = kind === 'ai';
  const silent = kind === 'silent';
  let workerLoads = 0;
  if (silent) context.on('request', req => {
    if (new URL(req.url()).pathname.startsWith('/noise/')) workerLoads++;
  });
  const pages = [];
  context.on('page', page => {
    page.on('websocket', () => report.sockets++);
    page.on('pageerror', () => report.errors++);
  });
  context.on('request', r => { if (new URL(r.url()).pathname === '/api/health') report.health++; });
  const phase = async name => {
    for (const page of pages) await expect(page.locator('#phase-pill')).toHaveText(name);
  };
  async function start() {
    await phase('等待准备');
    for (const page of pages) await page.click('#ready-player');
    await pages[0].click('#start-battle');
    await phase('玩家行动');
  }
  async function synchronized() {
    const first = await view(pages[0]);
    check(first?.connected);
    if (ai) {
      check(first.bot && first.bot !== first.viewer && first.publicState.players.some(p => p.player_id === first.bot));
    } else {
      await expect.poll(async () => (await view(pages[1]))?.revision).toBe(first.revision);
      const second = await view(pages[1]);
      check(first.viewer !== second.viewer && first.room === second.room && first.battle === second.battle);
      check(!first.cards.some(id => second.cards.includes(id)));
      check(JSON.stringify(first.publicState) === JSON.stringify(second.publicState));
    }
    return first;
  }
  try {
    const host = await context.newPage();
    pages.push(host);
    await host.goto(origin);
    await expect(host.locator('#transport-tag')).toContainText('QUIC');
    report.step = 'join';
    if (ai) {
      await host.click('#room-button');
      await host.fill('#player-name', '回声 · AI 队友');
      await host.click('[data-close="room-dialog"]');
      await host.click('#quick-start');
      await phase('玩家行动');
    } else {
      await host.click('#room-button');
      if (silent) await host.check('#chat-entry-input');
      await host.fill('#player-name', '联调');
      await host.click('#room-form button[type=submit]');
      await phase('等待准备');
      const popup = context.waitForEvent('page');
      await host.click('#invite-peer');
      const peer = await popup;
      pages.push(peer);
      if (silent) await peer.check('#chat-entry-input');
      await peer.fill('#player-name', '联调');
      await peer.click('#room-form button[type=submit]');
      if (kind === 'duo') {
        await expect(host.locator('#start-battle')).toBeDisabled();
        await expect(peer.locator('#ready-player')).toBeVisible();
        await expect(peer.locator('#start-battle')).toHaveCount(0);
        const third = await context.newPage();
        await third.goto(peer.url());
        await third.click('#room-form button[type=submit]');
        await expect(third.locator('#notice-text')).toContainText('房间已满');
        await third.close();
        report.thirdRejected = true;
      }
      await start();
    }
    report.step = 'views';
    const opening = await synchronized();
    if (silent) {
      for (const p of pages) await expect(p.locator('#chat-open')).toBeVisible();
    }
    if (ai) {
      const names = opening.publicState.players.map(p => p.display_name);
      check(names.length === 2 && names[0] === names[1]);
      await expect(host.locator('#peer-name')).toContainText('SERVER BOT');
      report.sameNameBot = true;
    }
    if (kind === 'shutdown') {
      report.step = 'shutdown';
      console.log('Room joined. Stop this sgl-room instance normally within 60 seconds.');
      for (const page of pages) {
        await expect(page.locator('#phase-pill')).toHaveText('连接已断开', { timeout: 65000 });
        await expect(page.locator('#end-turn')).toBeDisabled();
      }
      report.disconnected = 2;
    } else if (kind === 'close' || kind === 'refresh') {
      report.step = 'abort';
      if (kind === 'close') await pages[1].close();
      else await pages[1].reload();
      await expect(host.locator('#phase-pill')).toHaveText('战斗中止', { timeout: 45000 });
      await expect(host.locator('#end-turn')).toBeDisabled();
      report.aborted = true;
    } else {
      report.step = 'battle';
      for (let i = 0; i < 24; i++) {
        const before = await view(host);
        if (['Victory', 'Defeat'].includes(before.phase)) break;
        check(before.phase === 'PlayerPhase');
        for (const page of pages) {
          const turn = await view(page);
          if (turn.phase !== 'PlayerPhase' || !turn.alive || turn.ended || turn.round !== before.round) continue;
          if (kind !== 'loss') {
            for (let n = 0; n < 10; n++) {
              if (!await playOne(page)) break;
              report.plays++;
              if ((await view(page)).phase !== 'PlayerPhase') break;
            }
          }
          if (page === host && report.plays && !report.trace && (await view(page)).phase === 'PlayerPhase') {
            report.trace = await traceSummary(page);
          }
          if ((await view(page)).phase === 'PlayerPhase') await page.click('#end-turn');
          await expect.poll(async () => {
            const now = await view(page);
            return !now.busy && (now.ended || now.round !== before.round || now.phase !== 'PlayerPhase');
          }).toBe(true);
        }
        await expect.poll(async () => {
          const now = await view(host);
          return now.round !== before.round || now.phase !== 'PlayerPhase';
        }, { timeout: 15000 }).toBe(true);
        await synchronized();
      }
      report.step = 'ending';
      await phase(kind === 'loss' ? '战斗失败' : '战斗胜利');
      const end = await synchronized();
      report.outcome = end.phase;
      report.rounds = end.round;
      report.step = 'restart';
      await host.click('#restart-battle');
      if (!ai) {
        await phase('等待准备');
        const lobby = await synchronized();
        check(!lobby.battle && lobby.publicState.players.every(p => !p.ready));
        await start();
      } else await phase('玩家行动');
      const restarted = await synchronized();
      check(restarted.room === opening.room && restarted.battle && restarted.battle !== opening.battle
        && restarted.generation === opening.generation + 1);
      report.restarted = true;
    }
    if (silent) {
      report.workerLoads = workerLoads;
      check(workerLoads === 0);
      for (const p of pages) await expect(p.locator('.chat-message')).toHaveCount(0);
    }
    report.step = 'transport';
    check(!report.sockets && !report.health && !report.errors);
    report.gameplay = true;
    if (kind === 'duo' || ai) {
      report.step = 'trace';
      const t = report.trace;
      check(t && t.plays > 0 && t.distinctAttempts === t.plays && t.linked === t.plays && t.summaries === 1);
    }
    report.step = 'complete';
    report.ok = true;
  } catch {
    // Keep raw browser exceptions (including local addresses and IDs) out of the report.
    process.exitCode = 1;
  } finally {
    await context.close();
    console.log(JSON.stringify(report));
  }
}

if (process.argv.length > 3 || (process.argv.length === 3 && !['--shutdown', '--silent'].includes(process.argv[2]))) {
  throw new Error('Usage: node tests/a-acceptance/battle.mjs [--shutdown | --silent]');
}
const kinds = process.argv[2] === '--silent' ? ['silent'] : process.argv[2] ? ['shutdown'] : ['duo', 'loss', 'ai', 'close', 'refresh'];
const close = await serveStatic();
let managed;
try {
  if (kinds[0] === 'silent') {
    const { startRoom } = await import('../s6/room-process.mjs');
    managed = await startRoom(process.cwd());
  }
  await withFirefox(async browser => {
    for (const kind of kinds) await run(browser, kind);
  });
} finally {
  try {
    if (managed) {
      const { lines } = await managed.stop();
      const events = lines.filter(line => /^event=chat_(bound|forwarded|written|closed) /.test(line)).length;
      console.log(JSON.stringify({ chatEvents: events }));
      if (events) process.exitCode = 1;
    }
  } finally { await close(); }
}
