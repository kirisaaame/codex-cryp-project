// A's S7 cross-check: one real AI room, one stop, one complete stdout pair.
// Run this file from a combined checkout with the #21 launcher and #23 room.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const atStop = 'event=room_shutdown rooms=1 connections=1 bindings=1 cache_entries=2 ai_tasks=1';
const reclaimed = 'event=room_reclaimed rooms=0 bindings=0 cache_entries=0 ai_tasks=0';

export function assessAiStop(lines, rows) {
  const pair = lines.filter(line => /^event=room_(shutdown|reclaimed)\b/.test(line));
  const notified = rows.length === 3 && rows[0] === 'server_shutdown' &&
    rows[1] === 'fin' && rows[2] === 'callback';
  const counts = pair[0] === atStop && pair[1] === reclaimed;
  const udp = lines.some(line => / event=udp .* rx=[1-9]\d* tx=[1-9]\d* /.test(line));
  return { ok: counts && pair.length === 2 && notified && udp, counts, udp, notified,
    shutdownLines: pair.filter(line => line.startsWith('event=room_shutdown')).length,
    reclaimedLines: pair.filter(line => line.startsWith('event=room_reclaimed')).length };
}

async function run() {
  const load = file => import(pathToFileURL(resolve(file)));
  const { createLauncher } = await load('server/experiments/launcher.mjs');
  const { withFirefox } = await load('prototypes/quic-echo/firefox.mjs');
  const { labCerts } = await load('prototypes/quic-echo/serve.mjs');
  const { observe } = await load('tests/s6/page-observer.mjs');
  await withFirefox(async browser => {
    const ctx = await browser.newContext();
    ctx.setDefaultTimeout(10000);
    const lines = [];
    const owner = createLauncher((_alias, line) => {
      if (/^event=room_(shutdown|reclaimed)\b| event=udp /.test(line)) lines.push(line);
    });
    try {
      const endpoint = await owner.start('normal');
      const network = await observe(ctx, process.cwd(), endpoint.alias, endpoint.origin);
      const page = await ctx.newPage();
      await page.goto(endpoint.origin);
      await page.click('#quick-start');
      await page.waitForFunction(async () => {
        const { state } = await import('/game/view.mjs');
        return state.connected && !!state.snapshot && !state.busy;
      });
      await page.click('#end-turn');
      await page.waitForFunction(() => {
        const rows = window.b16.sessions.at(-1).rows;
        const end = rows.find(r => r.event === 'sent' && r.data.type === 'EndTurn');
        return end?.data.command_id && rows.some(r => r.event === 'decoded' &&
          r.data.type === 'CommandResult' && r.data.command_id === end.data.command_id &&
          r.data.payload.status === 'applied');
      });
      await owner.stop();
      const life = await endpoint.closed;
      await page.waitForFunction(() => window.b16.sessions.at(-1).rows.some(r => r.event === 'callback'));
      const rows = await page.evaluate(() => window.b16.sessions.at(-1).rows
        .filter(r => r.event === 'fin' || r.event === 'callback' ||
          (r.event === 'delivered' && r.data.type === 'RoomClosed'))
        .map(r => r.event === 'delivered' ? r.data.payload?.reason : r.event));
      const result = assessAiStop(lines, rows);
      const clean = life.expected === true && !Object.values(network).some(Boolean);
      console.log(JSON.stringify({ alias: endpoint.alias, ...result, clean, ok: result.ok && clean }));
      if (!result.ok || !clean) process.exitCode = 1;
    } finally {
      await Promise.all([owner.stop(), ctx.close()]);
    }
  }, { dir: labCerts });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run().catch(error => {
    console.error('AI shutdown probe failed:', error.code === 'ERR_MODULE_NOT_FOUND'
      ? 'run from a prepared S7 candidate' : error.name);
    process.exitCode = 1;
  });
}
