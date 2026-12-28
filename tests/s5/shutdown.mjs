// Run from C's checkout while its CLI is listening. This probe is separate
// from S5-01..04: it exercises an operator interrupt with a live connection.
import { checkShutdown } from './shutdown-check.mjs';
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
    await page.exposeFunction('reportDisconnect', () => console.log('Client disconnected'));
    await page.goto(origin + '/frames');
    await page.evaluate(async () => {
      const { selectTransport } = await import('/transport/index.mjs');
      const { createSession } = await import('/transport/session.mjs');
      const { openTransport } = selectTransport('quic');
      window.shutdownFrames = [];
      const session = createSession(openTransport, {
        onActivity() {},
        onClose() {
          window.shutdownFrames.push({ type: 'disconnected' });
          void window.reportDisconnect();
        },
        onError() { window.shutdownFrames.push({ type: 'error' }); },
        onMessage(m) { window.shutdownFrames.push(m); },
      });
      await session.connect();
      const request = session.command('JoinRoom', undefined, {
        mode: 'create', display_name: 'check', target_room_id: null, experiment_run_id: null,
      });
      const reply = await session.request(request);
      if (reply.payload.status !== 'applied') throw new Error('Join failed');
    });
    console.log('Room joined. Press Ctrl+C in the room server terminal within 60 seconds.');
    await page.waitForFunction(() => window.shutdownFrames.at(-1)?.type === 'disconnected',
      undefined, { timeout: 60000 });
    console.log('Shutdown verified', JSON.stringify(await page.evaluate(checkShutdown)));
  });
} finally {
  await close();
}
