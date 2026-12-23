import assert from 'node:assert/strict';
import { join } from 'node:path';
import { harness } from './harness.mjs';
import { withFirefox } from './firefox.mjs';
import { origin, serve } from './serve.mjs';
import { serveStatic } from '../../server/static.mjs';

const staticMode = process.argv.includes('--static');
const { run, startRust, log, until } = harness(staticMode ? 'B02' : 'S03');
const close = await (staticMode ? serveStatic() : serve());
let rust;
try {
  rust = await startRust('frames');
  await withFirefox(async browser => {
    const page = await browser.newPage();
    const errors = [], sockets = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('websocket', socket => sockets.push(socket.url()));
    if (staticMode) {
      // Observe legacy dependencies without requiring the game UI to keep them after S6.
      let health = null;
      page.on('response', response => {
        if (response.url() === origin + '/api/health') health = response.status();
      });
      assert.equal((await page.goto(origin)).status(), 200);
      await page.locator('[data-hydrated]').first().waitFor({ state: 'attached', timeout: 5000 });
      log('browser', { title: await page.title(), health, transportTag: await page.locator('#transport-tag').textContent() });
    }
    const schemas = new Set(), warnings = [];
    page.on('response', response => {
      if (response.ok() && response.url().endsWith('.schema.json')) schemas.add(new URL(response.url()).pathname);
    });
    page.on('console', msg => {
      if (['error', 'warning'].includes(msg.type())) warnings.push(msg.type());
    });
    await page.goto(origin + '/frames');
    assert.equal(page.url(), origin + '/frames');
    assert.match(await page.title(), /应用帧验证/);
    log('browser', { version: browser.version(), origin, node: process.version, viewport: page.viewportSize() });
    const button = page.getByRole('button');
    const status = page.getByRole('status');
    await page.locator('#name').fill('星河😀');
    async function verifySession(expected) {
      await button.click();
      // Connecting and stream-ready both set data-state to an empty string.
      // Wait for a terminal value and for this run's cleanup to complete.
      await page.waitForFunction(() => {
        const state = document.querySelector('#status').dataset.state;
        return (state === 'ok' || state === 'error') && !document.querySelector('form button').disabled;
      }, undefined, { timeout: 18000 });
      assert.equal(await status.getAttribute('data-state'), expected, await status.textContent());
    }
    await verifySession('ok');
    const rows = await page.locator('tbody tr').allTextContents();
    log('browser', { rows, status: await status.textContent(), errors, schemas: [...schemas], warnings });
    assert.deepEqual([...schemas].sort(), ['/protocol/server-message.schema.json', '/protocol/web-control.schema.json']);
    assert.deepEqual(rows, ['1HelloHelloAck', '2JoinRoomUNKNOWN_FIELD', '3JoinRoomSERVER_BUSY']);
    await page.screenshot({ path: join(run, 'frames.png') });
    await until(() => rust.lines.some(l => l.includes('session=1 event=closed')), 'session close');
    assert.equal(rust.lines.filter(l => l.includes('session=1 event=stream')).length, 1);
    assert.ok(!rust.lines.some(l => l.includes('session=1 event=error')), 'normal session failed to close gracefully');

    // Direct stream probes exercise byte boundaries and fatal errors which
    // cannot be produced by the normal session API.
    async function probe(kind) {
      const result = await page.evaluate(async kind => {
        const { endpoint } = await import('/transport/webtransport.mjs');
        const { createDecoder, encodeFrame } = await import('/transport/frame.mjs');
        const wt = new WebTransport(endpoint, { requireUnreliable: true, allowPooling: false });
        wt.closed.catch(() => {});
        let timer;
        const replies = [];
        const decoder = createDecoder(text => {
          const m = JSON.parse(text);
          replies.push([m.message_seq, m.payload.code ?? m.type, m.command_id, m.payload.fatal]);
        }, () => wt.close());
        const hello = { protocol_version: 1, type: 'Hello', command_id: crypto.randomUUID(), server_instance_id: null,
          room_id: null, battle_id: null, round: null, payload: { client_version: 'web-0.1.0' } };
        const go = async () => {
          await wt.ready;
          const stream = await wt.createBidirectionalStream();
          const writer = stream.writable.getWriter(), reader = stream.readable.getReader();
          const write = bytes => writer.write(new Uint8Array(bytes));
          const receive = async count => {
            while (replies.length < count) {
              const { done, value } = await reader.read();
              if (done) break;
              decoder.push(value);
            }
          };
          if (kind === 'version') hello.protocol_version = 2;
          if (kind === 'before') {
            hello.type = 'JoinRoom';
            hello.server_instance_id = crypto.randomUUID();
            hello.payload = { mode: 'create', target_room_id: null, display_name: '旅人', experiment_run_id: null };
          }
          const text = JSON.stringify(hello);
          const first = encodeFrame(kind === 'max' ? text.padEnd(65536) : text);
          if (kind === 'split') {
            for (const byte of first) await write([byte]);
          } else await write(first);
          await receive(1);
          if (replies[0]?.[2] !== hello.command_id) throw new Error('unmatched Hello');
          if (kind === 'split') {
            const bad = encodeFrame('{"x":1,"x":2}');
            const good = encodeFrame(JSON.stringify({ ...hello, command_id: crypto.randomUUID() }));
            await write([...bad, ...bad, ...good, ...bad, ...bad, ...bad]);
            await receive(7);
          }
          if (kind === 'extra') {
            const other = await wt.createBidirectionalStream();
            await other.writable.getWriter().write(first).catch(() => {});
          }
          if (kind === 'length') await write([0,1,0,1]);
          if (kind === 'max') await write([0,0,0,0]);
          if (kind === 'truncated') {
            await write([0,0,0,2,123]);
            await writer.close();
          }
          if (kind === 'slow') await write([0,0,0,2]);
          if (kind === 'utf8') await write([0,0,0,1,255]);
          await wt.closed.catch(() => {});
          return replies.map(([seq, code, id, fatal]) => [seq, code, id !== null, Boolean(fatal)]);
        };
        try {
          return await Promise.race([go(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('probe timeout ' + kind)), 8500);
          })]);
        } finally { clearTimeout(timer); decoder.close(); wt.close(); }
      }, kind);
      log('browser', { kind, result });
      return result;
    }
    const ack = [1, 'HelloAck', true, false];
    const bad = n => [n, 'MALFORMED_MESSAGE', false, n === 7];
    assert.deepEqual(await probe('split'), [ack, bad(2), bad(3), [4, 'UNEXPECTED_MESSAGE', true, false], bad(5), bad(6), bad(7)]);
    assert.deepEqual(await probe('version'), [[1, 'UNSUPPORTED_VERSION', true, true]]);
    assert.deepEqual(await probe('before'), [[1, 'HELLO_REQUIRED', true, true]]);
    for (const kind of ['length', 'max', 'truncated', 'utf8', 'extra', 'slow']) assert.deepEqual(await probe(kind), [ack]);
    await until(() => rust.lines.some(l => l.includes('event=frame_error kind=TimedOut')), 'body deadline');
    assert.equal(rust.lines.filter(l => l.includes('event=frame_error kind=InvalidData')).length, 3);
    assert.ok(rust.lines.some(l => l.includes('event=frame_error kind=UnexpectedEof')));
    assert.ok(rust.lines.some(l => l.includes('event=rejected field=second_bi')));
    await rust.stop();
    rust = null;
    if (staticMode) assert.equal((await page.reload()).status(), 200);
    await verifySession('error');
    assert.deepEqual(await page.locator('tbody tr').allTextContents(), []);
    assert.deepEqual(sockets, []);
    assert.deepEqual(errors, []);
    log('browser', { offline: await status.textContent(), sockets, errors, warnings });
  });
} finally {
  try { await rust?.stop(); } finally { await close(); }
}
log('evidence', { result: 'passed' });
