// Run from C's checkout while its CLI is listening. This probe is separate
// from S5-01..04: it exercises an operator interrupt with a live connection.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = path => import(pathToFileURL(resolve(path)).href);
const { withFirefox } = await load('prototypes/quic-echo/firefox.mjs');
const { serveStatic } = await load('server/static.mjs');
const { origin } = await load('server/loopback-https.mjs');

const close = await serveStatic();
try {
  await withFirefox(async browser => {
    const page = await browser.newPage();
    await page.goto(origin + '/frames');
    await page.evaluate(async () => {
      const { selectTransport } = await import('/transport/index.mjs');
      const { createSession } = await import('/transport/session.mjs');
      const { openTransport } = selectTransport('quic');
      window.steps = [];
      const session = createSession(openTransport, {
        onActivity() {},
        onClose() { window.steps.push('disconnected'); },
        onError() { window.steps.push('error'); },
        onMessage(m) {
          if (m.type === 'RoomClosed' && m.payload.reason === 'server_shutdown') {
            window.steps.push('server_shutdown');
          } else {
            window.steps.push(m.type);
          }
        },
      });
      await session.connect();
      const request = session.command('JoinRoom', undefined, {
        mode: 'create', display_name: 'check', target_room_id: null, experiment_run_id: null,
      });
      const reply = await session.request(request);
      if (reply.payload.status !== 'applied') throw new Error('Join failed');
    });
    console.log('Room joined. Press Ctrl+C in the room server terminal within 60 seconds.');
    await page.waitForFunction(() => window.steps.includes('disconnected'), undefined, { timeout: 60000 });
    const steps = await page.evaluate(() => window.steps);
    console.log(steps.join(' -> '));
    if (steps.indexOf('server_shutdown') < 0 || steps.indexOf('server_shutdown') > steps.indexOf('disconnected')) {
      throw new Error('Missing RoomClosed(server_shutdown) before disconnect');
    }
  });
} finally {
  await close();
}
