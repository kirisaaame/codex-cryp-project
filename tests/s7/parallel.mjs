// Keep the default S6 service, page and normal Firefox trust profile alive
// across a full S7 subprocess, including its independent trusted control.
import { execFile } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { serveStatic } from '../../server/static.mjs';
import { certs, origin } from '../../server/loopback-https.mjs';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { revision } from '../s5/evidence.mjs';
import { ordinaryRoom, saveStartup } from '../s6/ordinary.mjs';
import { check, checkParallelLink, released, save } from './check.mjs';

const alias = 'B17-' + randomBytes(10).toString('hex');
const fingerprint = async name => new X509Certificate(await readFile(new URL(name, certs))).fingerprint256;
const rooms = [];
const candidate = revision('.');
const directory = 'artifacts/b17/' + alias;
await mkdir(directory, { recursive: true });
let room, close, listenFailure, stage = 'static listen';
try {
  close = await serveStatic();
  stage = 'ordinary startup';
  room = await ordinaryRoom('.', rooms);
  stage = 'ordinary page';
  await withFirefox(async browser => {
    const { game } = await import('./page.mjs');
    const normal = await game(browser, { origin, udpPort: 4433, alias, instance: room.id });
    stage = 'parallel S7';
    const { stdout } = await promisify(execFile)(process.execPath, ['tests/s7/run.mjs', alias], { windowsHide: true });
    const summaries = [...stdout.matchAll(/^B17 (B17-[a-f0-9]{20}) 16 checks\./gm)];
    check(summaries.length === 1, 'missing or duplicate S7 result');
    const suite = summaries[0][1];
    // This reference locates the child manifest. Only room.stop() below
    // supplies the default room's transport and resource observations.
    const child = file => readFile('artifacts/b17/' + suite + '/' + file + '.json', 'utf8').then(JSON.parse);
    checkParallelLink({ alias, suite, candidate }, await child('suite'), await child('result'));
    console.log(stdout.trim());
    stage = 'ordinary play and shutdown';
    let elapsed_ms;
    const data = await normal.finish(null, async () => {
      const start = performance.now();
      const result = await room.stop();
      await close();
      elapsed_ms = Math.ceil(performance.now() - start);
      check(elapsed_ms <= 3000 && result.lines.includes('event=room_config scenario=normal experiment_run=none fixture=none') &&
        !result.lines.some(l => l.startsWith('event=isolation ')), 'ordinary shutdown');
      await released({ tcpPort: 3000, udpPort: 4433 });
      return result;
    });
    await save(alias, { candidate, label: 'default_room', suite, firefox: browser.version(), elapsed_ms, data,
      trustRoot: await fingerprint('ca.pem'), fingerprint: await fingerprint('server.pem') });
    console.log('ordinary', alias, 'S7', suite, 'stop_ms', elapsed_ms);
  });
} catch (error) {
  if (!close) listenFailure = error.code === 'EADDRINUSE' ? 'address_in_use' : 'listen_failed';
  console.error('B17', alias, stage, error.name, error.stack?.match(/tests[\\/]s[67][\\/][\w.-]+:\d+/g)?.slice(0, 3));
  // Preserve the child test location, never the raw Playwright error or URL.
  if (error.stderr) console.error(error.stderr.match(
    /S7 failed [\w-]+|ROOM_READY_TIMEOUT|TimeoutError|AssertionError|tests[\\/]s[67][\\/][\w.-]+:\d+|B17-[0-9a-f]{20}|unknown/g));
  process.exitCode = 1;
} finally {
  const start = performance.now();
  try {
    await Promise.all([room?.stop(), close?.()]);
  } finally {
    const elapsed = Math.ceil(performance.now() - start);
    const ok = await saveStartup(directory, { alias, candidate, listenFailure, rooms });
    if (!ok) process.exitCode = 1;
    if (process.exitCode && room) console.error('ordinary cleanup', alias, ok ? 'released' : 'busy', elapsed, 'ms');
  }
}
