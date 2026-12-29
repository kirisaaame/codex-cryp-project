import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Serve the candidate's own modules with observation statements at unique
// anchors. No substituted transport, requests, responses or game decisions.
// All page-local objects (including snapshots) are transient, never exported.
const taps = {
  'transport/webtransport.mjs': [
    ['const queue = [];', 'const log = window.b16.open();'],
    ['await writer.write(queue[0].bytes);', "log('sent', JSON.parse(new TextDecoder().decode(queue[0].bytes.subarray(4))));"],
    ['decoder.end();', "log('fin');"],
    ['function status(state, reason, code) {', "log(state);"],
  ],
  'transport/session.mjs': [
    ['onText(text) {', "observeFrame('decoded', JSON.parse(text));"],
    ['current = openTransport(callbacks);', 'observeFrame = window.b16.log;'],
    ['const traceId = crypto.randomUUID();', 'let observeFrame; window.b16.trace = traceId;'],
  ],
  'game/controller.mjs': [
    ['function onMessage(m, command) {', "window.b16.log('delivered', m);"],
    ['onClose() {', "window.b16.log('callback');"],
  ],
  'visualization/player.mjs': [
    ['const existing = state.traces.findIndex(t => t.attempt_id === record.attempt_id);',
      "window.b16.log(existing < 0 ? 'insert' : 'replace', record.attempt_id);"],
    ['state.animationStep = next;', "if (next === 0) window.b16.log('animation', state.trace.attempt_id);"],
  ],
};

export async function observe(context, cwd, run, origin = 'https://localhost:3000', { traces = false } = {}) {
  const counts = { sockets: 0, health: 0, errors: 0 };
  context.on('page', page => {
    page.on('websocket', () => counts.sockets++);
    page.on('pageerror', () => counts.errors++);
  });
  context.on('request', r => { if (new URL(r.url()).pathname === '/api/health') counts.health++; });
  await context.addInitScript(run => {
    window.b16 = {
      sessions: [],
      open() {
        const rows = [];
        this.sessions.push({ run, trace: this.trace, rows });
        this.log = (event, data) => rows.push({ event, data });
        return this.log;
      },
    };
  }, run);
  for (const [path, anchors] of Object.entries(taps)) {
    let body = await readFile(join(cwd, 'web', path), 'utf8');
    if (path === 'transport/webtransport.mjs' && origin !== 'https://localhost:3000') {
      body = body.replace('closed = true;', "closed = true; if (error) log('failure_kind', code ?? error.name);");
    }
    const points = [...anchors];
    if (traces && path === 'game/controller.mjs') {
      points.push(['onTrace(record) {', "if (record.attempt_id) window.b16.log('trace', structuredClone(record));"]);
    }
    for (const [anchor, extra] of points) {
      if (body.split(anchor).length !== 2) throw new Error('candidate observation point changed: ' + path);
      body = body.replace(anchor, anchor + '\n' + extra);
    }
    await context.route(origin + '/' + path, route =>
      route.fulfill({ contentType: 'text/javascript; charset=utf-8', body }));
  }
  return counts;
}

export async function capture(page) {
  const pending = page.waitForEvent('download');
  await page.click('#export-events');
  const file = await pending;
  try {
    const summary = JSON.parse(await readFile(await file.path(), 'utf8'));
    const session = await page.evaluate(() => window.b16.sessions.at(-1));
    return { ...session, summary };
  } finally { await file.delete(); }
}

export function view(page) {
  return page.evaluate(async () => {
    const { state } = await import('/game/view.mjs');
    return { snapshot: state.snapshot, connected: state.connected, busy: state.busy };
  });
}
