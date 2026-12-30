// S6 display checks for a candidate checkout. The WS controls are independent
// of Rust; only the renderer fixture calls presentation callbacks directly.
import { readFile } from 'node:fs/promises';
import { createApp } from '../../server/index.mjs';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';

const fixtures = JSON.parse(await readFile(new URL('../fixtures/b04-traces.json', import.meta.url), 'utf8'));
const upgradeOnly = process.argv[2] === '--upgrade-only';
const socketOnly = process.argv[2] === '--socket-only';
if (process.argv.length > (upgradeOnly || socketOnly ? 3 : 2)) {
  throw new Error('Usage: node tests/a-acceptance/handoff.mjs [--upgrade-only | --socket-only]');
}
const app = await createApp({ port: 0, lab: false });

async function exported(page, report) {
  report.step = 'export';
  const pending = page.waitForEvent('download');
  await page.click('#export-events');
  const file = await pending;
  const data = JSON.parse(await readFile(await file.path(), 'utf8'));
  await file.delete();
  return data;
}

// A successful opening followed by a normal close is not a failed upgrade.
async function normalClose(page, report) {
  report.step = 'navigate';
  await page.goto(app.url);
  report.step = 'normal-close';
  Object.assign(report, await page.evaluate(async () => {
    const { openWebSocket } = await import('/transport/websocket.mjs');
    const result = { opened: false, closed: 0, failures: 0 };
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('No open or close event')), 6000);
    });
    let finish;
    const closed = new Promise(resolve => { finish = resolve; });
    const socket = openWebSocket({
      onText() {},
      onStatus(event) { if (event.state === 'failed') result.failures++; },
      onClose() { result.closed++; finish(); },
    });
    try {
      await Promise.race([socket.ready, deadline]);
      result.opened = true;
      socket.close();
      await Promise.race([closed, deadline]);
      return result;
    } finally {
      clearTimeout(timer);
      if (!result.closed) socket.close();
    }
  }));
  return report.opened && report.closed === 1 && report.failures === 0;
}

async function refusal(page, report) {
  report.step = 'navigate';
  await page.goto(app.url);
  const original = app.server.listeners('upgrade');
  for (const fn of original) app.server.off('upgrade', fn);
  report.responses = 0;
  function refused(req, socket) {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      () => report.responses++);
  }
  app.server.on('upgrade', refused);
  try {
    report.step = 'refused-upgrade';
    await page.click('#quick-start');
    await page.waitForFunction(() => document.querySelector('#connection-status').textContent.includes('连接失败'));
    const { connection, traces } = await exported(page, report);
    report.transportError = connection.code === 'transport_error';
    report.unknown = connection.code === 'unknown';
    return report.responses === 1 && report.transportError && !traces.length;
  } finally {
    app.server.off('upgrade', refused);
    for (const fn of original) app.server.on('upgrade', fn);
  }
}

async function latePlay(page, report) {
  const requests = [], replies = [];
  const first = Promise.withResolvers();
  report.step = 'setup';
  await page.routeWebSocket('**/socket', client => {
    const server = client.connectToServer();
    client.onMessage(data => {
      if (JSON.parse(data).type === 'PlayCard') requests.push(data);
      server.send(data);
    });
    server.onMessage(data => {
      const msg = JSON.parse(data);
      if (msg.type === 'CommandResult' && requests.length && replies.length < 2) {
        replies.push(data);
        if (replies.length === 1) first.resolve();
        if (replies.length === 2) for (const reply of replies) client.send(reply);
      } else client.send(data);
    });
  });
  const time = Date.now();
  await page.clock.install({ time: new Date(time) });
  report.step = 'navigate';
  await page.goto(app.url);
  report.step = 'quick-start';
  await page.click('#quick-start');
  await page.waitForSelector('.card:enabled');
  report.step = 'play';
  await page.clock.pauseAt(new Date(time + 30000));
  const before = await page.locator('#revision-label').textContent();
  const card = page.locator('.card:enabled').first();
  const heal = await card.evaluate(c => c.classList.contains('heal'));
  await card.click();
  if (heal) await page.click('#self-target');
  await page.click('#confirm-card');
  report.step = 'first-receipt';
  let timer;
  try {
    await Promise.race([first.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DOMException('First receipt', 'TimeoutError')), 8000);
    })]);
  } finally { clearTimeout(timer); }
  report.step = 'wait-notice';
  const label = () => page.locator('#trace-status').textContent();
  await page.clock.fastForward(2999);
  report.notEarly = await label() === '等待服务端裁决';
  await page.clock.fastForward(1);
  report.waiting = await label() === '正在等待服务端确认';
  await page.clock.fastForward(4000);
  report.uncertain = await label() === '结果未判定' && await page.locator('#retry-command').isVisible();
  report.sendsBeforeRetry = requests.length;
  report.step = 'manual-retry';
  await page.click('#retry-command');
  await page.clock.resume();
  await page.waitForFunction(() => document.querySelector('#trace-status').textContent === '操作已确认');
  const { traces } = await exported(page, report);
  report.identicalRetry = requests.length === 2 && requests[0] === requests[1];
  report.originalThenDuplicate = replies.map(r => JSON.parse(r).payload.status).join() === 'applied,duplicate';
  report.twoAttempts = traces.length === 2 && traces[0].command_id === traces[1].command_id
    && traces[0].attempt_id !== traces[1].attempt_id;
  const revision = text => Number(text.match(/REV (\d+)/)[1]);
  report.delta = revision(await page.locator('#revision-label').textContent()) - revision(before);
  return report.notEarly && report.waiting && report.uncertain && report.sendsBeforeRetry === 1
    && report.identicalRetry && report.originalThenDuplicate && report.twoAttempts && report.delta === 1;
}

// S6-09. Capture two games in the local WS reference app. Once the last
// play has settled, only the test browser sees the three late deliveries.
// The fixture never resends a command to a server.
async function staleViews(page, report) {
  const { playOne } = await import('../e2e/actions.mjs');
  let display, sequence = 0, receipt, push, outgoing = 0;
  await page.routeWebSocket('**/socket', client => {
    display = client;
    const server = client.connectToServer();
    client.onMessage(data => { outgoing++; server.send(data); });
    server.onMessage(data => {
      const msg = JSON.parse(data);
      if (msg.protocol_version === 1) sequence = msg.message_seq;
      if (msg.type === 'CommandResult') receipt = msg;
      if (msg.type === 'StateUpdate' && msg.command_id === null) push ??= msg;
      client.send(data);
    });
  });
  const snapshot = async () => {
    await page.waitForFunction(() => window.testStableView());
    return page.evaluate(() => window.testStableView());
  };
  const playerPhase = () => page.waitForFunction(() =>
    window.testStableView()?.phase === 'PlayerPhase');
  report.step = 'first battle';
  await page.goto(app.url);
  await page.evaluate(async () => {
    const { state } = await import('/game/view.mjs');
    window.testStableView = () => state.connected && !state.busy ? state.snapshot : null;
    // Wait for actual dispatch in this page, independent of machine speed.
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', event => {
          const m = JSON.parse(event.data);
          if (m.protocol_version === 1) window.lastViewSequence = m.message_seq;
        });
      }
    };
  });
  await page.click('#quick-start');
  report.step = 'opening view';
  await playerPhase();
  for (let i = 0; i < 55; i++) {
    report.step = 'read turn';
    const before = await snapshot();
    if (before.phase === 'Victory') break;
    report.step = 'play turn';
    if (await playOne(page)) continue;
    report.step = 'advance turn';
    await page.click('#end-turn');
    await page.waitForFunction(round => {
      const view = window.testStableView();
      return view && (view.round !== round || view.phase === 'Victory');
    }, before.round);
  }
  if ((await snapshot()).phase !== 'Victory' || !push) return false;
  report.step = 'new battle';
  await page.click('#restart-battle');
  await playerPhase();
  const opening = await snapshot();
  if (!await playOne(page)) return false;
  await playerPhase();
  const settled = await snapshot();
  if (opening.battle_id === push.payload.snapshot.battle_id ||
      opening.room_id !== push.payload.snapshot.room_id ||
      settled.revision !== opening.revision + 1 ||
      receipt.payload.snapshot.revision !== settled.revision) return false;
  const original = (await exported(page, report)).traces;
  const writes = outgoing;
  const previous = { ...push, payload: { ...push.payload, snapshot: opening } };
  for (const [label, sample] of [['old view', previous], ['duplicate reply', receipt], ['old battle', push]]) {
    report.step = label;
    display.send(JSON.stringify({ ...sample, message_seq: ++sequence }));
    await page.waitForFunction(seq => window.lastViewSequence === seq, sequence);
    if (JSON.stringify(await snapshot()) !== JSON.stringify(settled)) return false;
    if (JSON.stringify((await exported(page, report)).traces) !== JSON.stringify(original)) return false;
  }
  report.viewsUnchanged = 3;
  report.extraRequests = outgoing - writes;
  return original.length > 0 && !report.extraRequests;
}

async function playback(page, report, fixture) {
  report.step = 'navigate';
  await page.goto(app.url);
  report.step = 'render-fixture';
  await page.evaluate(async ({ connection, commands }) => {
    const panel = await import('/visualization/connection.mjs');
    const player = await import('/visualization/player.mjs');
    const event = (node, outcome, sequence, code = null) => panel.applyConnectionEvent({
      trace_id: connection.connection_trace_id, event_id: crypto.randomUUID(), source: 'client_runtime',
      node, sequence, outcome, code,
    }, 'webtransport_quic');
    event('connection_start', 'entered', 0);
    if (connection.result === 'HelloAck') event('connection_ready', 'passed', 1);
    else event('connection_failed', 'rejected', 1, 'unknown');
    for (const record of commands) {
      player.startAttempt(record, 'fixture');
      player.applyTrace({ ...record, steps: record.steps.slice(0, 2), result: null });
      player.markSent(record);
      player.applyTrace(record);
      player.applyTrace(record);
      // A late snapshot from a different connection must not replace the result.
      player.applyTrace({ ...record, connection_trace_id: crypto.randomUUID() });
    }
  }, fixture);
  const { connection, traces } = await exported(page, report);
  report.attempts = traces.length;
  report.linked = traces.filter(t => t.connection_trace_id === connection.trace_id).length;
  const expected = { normal: ['applied'], duplicate_request: ['applied', 'duplicate'],
    forged_value: ['rejected'], certificate_failure: [] }[fixture.scenario];
  report.verdicts = traces.length === expected.length && traces.every((t, i) =>
    t.status === expected[i] && t.attempt_id === fixture.commands[i].attempt_id
      && t.events.filter(e => e.node === 'receipt').length === 1);
  if (fixture.scenario === 'certificate_failure') {
    return report.verdicts && connection.code === 'unknown' && connection.status === 'failed';
  }
  if (fixture.scenario === 'forged_value') report.verdicts &&= traces[0].code === 'UNKNOWN_FIELD';
  if (fixture.scenario === 'duplicate_request') report.verdicts &&= traces[1].code === 'DUPLICATE_COMMAND'
    && traces[0].command_id === traces[1].command_id && !traces[1].events.some(e => e.node === 'state_commit');
  return report.verdicts && report.linked === traces.length;
}

try {
  await withFirefox(async browser => {
    async function run(name, fn) {
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      const report = { name, ok: false };
      try {
        report.ok = Boolean(await fn(page, report));
        delete report.step;
      } catch (error) {
        // Keep the failing stage, never the exception text, URL, request or hand.
        report.interrupted = true;
        report.timeout = error?.name === 'TimeoutError';
      } finally { await page.close(); }
      if (!report.ok) process.exitCode = 1;
      console.log(JSON.stringify(report));
    }
    await run('upgrade', refusal);
    if (upgradeOnly) return;
    await run('normal-close', normalClose);
    if (socketOnly) return;
    await run('late', latePlay);
    await run('stale-views', staleViews);
    for (const f of fixtures) await run(f.scenario, (p, r) => playback(p, r, f));
  }, { trust: false });
} finally {
  await app.close();
}
