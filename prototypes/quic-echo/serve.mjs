import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { certs, origin, serveHttps } from '../../server/loopback-https.mjs';

export { certs, origin };
export const labCerts = new URL('../quic-s2/trusted/', certs);

export async function serve({ lab = false, wrongOrigin = false } = {}) {
  const port = lab && wrongOrigin ? 3001 : 3000;
  const dir = lab ? labCerts : certs;
  const sources = lab ? 'https://localhost:4433 https://localhost:4434 https://localhost:4435' : undefined;
  const assets = new Map();
  for (const [path, file, type] of [
    ['/', 'public/index.html', 'text/html'],
    ['/frames', 'public/frames.html', 'text/html'],
    ['/frames.css', 'public/style.css', 'text/css'],
    ['/frames.mjs', 'public/frames.mjs', 'text/javascript'],
    ...['frame', 'index', 'session', 'trace', 'webtransport', 'websocket'].map(name =>
      ['/transport/' + name + '.mjs', '../../web/transport/' + name + '.mjs', 'text/javascript']),
    ...['schema.mjs', 'strict.mjs', 'server-message.schema.json', 'web-control.schema.json'].map(name =>
      ['/protocol/' + name, '../../protocol/' + name, name.endsWith('.json') ? 'application/json' : 'text/javascript']),
    ['/echo.mjs', 'public/echo.mjs', 'text/javascript'],
    ['/probe.mjs', 'public/probe.mjs', 'text/javascript'],
    ['/style.css', 'public/style.css', 'text/css'],
    ['/mark.svg', '../../web/public/assets/mark.svg', 'image/svg+xml'],
  ]) assets.set(path, { body: readFileSync(new URL(file, import.meta.url)), type });

  return serveHttps((req, res) => {
    const file = assets.get(req.url);
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': file.type + '; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end(file.body);
  }, { port, dir, sources });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const close = await serve();
  console.log('SecureGameLink S1', origin);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
