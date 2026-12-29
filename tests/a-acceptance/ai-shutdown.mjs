// A's S7 cross-check: one AI room or one empty process, one stop, one stdout pair.
// Run this file from a combined checkout with the #21 launcher and #23 room.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const atStop = 'event=room_shutdown rooms=1 connections=1 bindings=1 cache_entries=2 ai_tasks=1';
const empty = 'event=room_shutdown rooms=0 connections=0 bindings=0 cache_entries=0 ai_tasks=0';
const reclaimed = 'event=room_reclaimed rooms=0 bindings=0 cache_entries=0 ai_tasks=0';

function assessPair(lines, expected) {
  const pair = lines.filter(line => /^event=room_(shutdown|reclaimed)\b/.test(line));
  return { counts: pair[0] === expected && pair[1] === reclaimed,
    shutdownLines: pair.filter(line => line.startsWith('event=room_shutdown')).length,
    reclaimedLines: pair.filter(line => line.startsWith('event=room_reclaimed')).length };
}

function onePair(result) {
  return result.counts && result.shutdownLines === 1 && result.reclaimedLines === 1;
}

export function assessEmptyStop(lines) {
  const pair = assessPair(lines, empty);
  const idle = lines.includes('event=room_init rooms=0') &&
    !lines.some(line => /^(?:session=|event=room_(?:enqueued|dequeued|decided)\b)/.test(line));
  return { ok: onePair(pair) && idle, ...pair, idle };
}

export function assessAiStop(lines, rows) {
  const pair = assessPair(lines, atStop);
  const notified = rows.length === 3 && rows[0] === 'server_shutdown' &&
    rows[1] === 'fin' && rows[2] === 'callback';
  const udp = lines.some(line => / event=udp .* rx=[1-9]\d* tx=[1-9]\d* /.test(line));
  return { ok: onePair(pair) && notified && udp, ...pair, udp, notified };
}

async function runEmpty(createLauncher) {
  const lines = [];
  const owner = createLauncher((_alias, line) => lines.push(line));
  try {
    const endpoint = await owner.start('normal');
    await owner.stop();
    const life = await endpoint.closed;
    const result = assessEmptyStop(lines);
    const clean = life.expected === true;
    console.log(JSON.stringify({ alias: endpoint.alias, ...result, clean, ok: result.ok && clean }));
    if (!result.ok || !clean) process.exitCode = 1;
  } finally {
    await owner.stop();
  }
}

async function run(progress) {
  const load = file => import(pathToFileURL(resolve(file)));
  const { createLauncher } = await load('server/experiments/launcher.mjs');
  if (process.argv.length === 3 && process.argv[2] === '--empty') return runEmpty(createLauncher);
  if (process.argv.length !== 2) throw new TypeError('expected no option or --empty');
  const { withFirefox } = await load('prototypes/quic-echo/firefox.mjs');
  const { labCerts } = await load('prototypes/quic-echo/serve.mjs');
  const { observe } = await load('tests/s6/page-observer.mjs');
  progress.stage = 'browser';
  await withFirefox(async browser => {
    const ctx = await browser.newContext();
    ctx.setDefaultTimeout(10000);
    const lines = [];
    const owner = createLauncher((_alias, line) => {
      if (/^event=room_(shutdown|reclaimed)\b| event=udp /.test(line)) lines.push(line);
    });
    try {
      progress.stage = 'launch';
      const endpoint = await owner.start('normal');
      progress.alias = endpoint.alias;
      progress.stage = 'observe';
      const network = await observe(ctx, process.cwd(), endpoint.alias, endpoint.origin);
      const page = await ctx.newPage();
      progress.stage = 'navigate';
      await page.goto(endpoint.origin);
      progress.stage = 'join';
      await page.click('#quick-start');
      await page.waitForFunction(async () => {
        const { state } = await import('/game/view.mjs');
        return state.connected && !!state.snapshot && !state.busy;
      });
      progress.stage = 'end-turn';
      await page.click('#end-turn');
      await page.waitForFunction(() => {
        const rows = window.b16.sessions.at(-1).rows;
        const end = rows.find(r => r.event === 'sent' && r.data.type === 'EndTurn');
        return end?.data.command_id && rows.some(r => r.event === 'decoded' &&
          r.data.type === 'CommandResult' && r.data.command_id === end.data.command_id &&
          r.data.payload.status === 'applied');
      });
      progress.stage = 'stop';
      await owner.stop();
      const life = await endpoint.closed;
      progress.stage = 'callback';
      await page.waitForFunction(() => window.b16.sessions.at(-1).rows.some(r => r.event === 'callback'));
      progress.stage = 'read-events';
      const rows = await page.evaluate(() => window.b16.sessions.at(-1).rows
        .filter(r => r.event === 'fin' || r.event === 'callback' ||
          (r.event === 'delivered' && r.data.type === 'RoomClosed'))
        .map(r => r.event === 'delivered' ? r.data.payload?.reason : r.event));
      const result = assessAiStop(lines, rows);
      const clean = life.expected === true && !Object.values(network).some(Boolean);
      console.log(JSON.stringify({ alias: endpoint.alias, ...result, clean, ok: result.ok && clean }));
      if (!result.ok || !clean) process.exitCode = 1;
      progress.stage = 'teardown';
    } finally {
      await Promise.all([owner.stop(), ctx.close()]);
    }
  }, { dir: labCerts });
}

// Pre-PID failures have no room stdout. Keep only the launcher's exact, safe alias.
export function shutdownFailure(error, progress = {}) {
  if (error?.code === 'ERR_MODULE_NOT_FOUND') return 'run from a prepared S7 candidate';
  const match = typeof error?.message === 'string' &&
    /^(隔离启动超时|隔离启动或运行失败) (B17-[0-9a-f]{20})$/.exec(error.message);
  if (match && match[1] === '隔离启动超时' && error.code === 'ROOM_READY_TIMEOUT') {
    return 'ROOM_READY_TIMEOUT ' + match[2];
  }
  if (match && match[1] === '隔离启动或运行失败') return 'ROOM_FAILED ' + match[2];
  // After launch, expose only our own stage and the validated local run alias.
  const stages = ['browser', 'launch', 'observe', 'navigate', 'join', 'end-turn', 'stop',
    'callback', 'read-events', 'teardown'];
  if (!stages.includes(progress.stage)) return 'probe error';
  const alias = typeof progress.alias === 'string' && /^B17-[0-9a-f]{20}$/.test(progress.alias)
    ? ' ' + progress.alias : '';
  return 'probe error stage=' + progress.stage + alias;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const progress = {};
  await run(progress).catch(error => {
    const probe = process.argv[2] === '--empty' ? 'Empty room' : 'AI';
    console.error(probe + ' shutdown probe failed:', shutdownFailure(error, progress));
    process.exitCode = 1;
  });
}
