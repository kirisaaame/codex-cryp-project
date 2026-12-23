import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const origin = 'https://localhost:3000';
export const certs = new URL('../../local-data/certs/quic/', import.meta.url);
export const labCerts = new URL('../quic-s2/trusted/', certs);

export async function serve({ lab = false, wrongOrigin = false } = {}) {
  const port = lab && wrongOrigin ? 3001 : 3000;
  const dir = lab ? labCerts : certs;
  const sources = lab ? 'https://localhost:4433 https://localhost:4434 https://localhost:4435' : 'https://localhost:4433';
  const tls = {
    minVersion: 'TLSv1.3',
    cert: readFileSync(new URL('server.pem', dir)),
    key: readFileSync(new URL('server-key.pem', dir)),
  };
  const assets = new Map();
  for (const [path, file, type] of [
    ['/', 'public/index.html', 'text/html'],
    ['/frames', 'public/frames.html', 'text/html'],
    ['/frames.mjs', 'public/frames.mjs', 'text/javascript'],
    ...['frame', 'index', 'session', 'webtransport', 'websocket'].map(name =>
      ['/transport/' + name + '.mjs', '../../web/transport/' + name + '.mjs', 'text/javascript']),
    ...['schema.mjs', 'strict.mjs', 'server-message.schema.json', 'web-control.schema.json'].map(name =>
      ['/protocol/' + name, '../../protocol/' + name, name.endsWith('.json') ? 'application/json' : 'text/javascript']),
    ['/echo.mjs', 'public/echo.mjs', 'text/javascript'],
    ['/probe.mjs', 'public/probe.mjs', 'text/javascript'],
    ['/style.css', 'public/style.css', 'text/css'],
    ['/mark.svg', '../../web/public/assets/mark.svg', 'image/svg+xml'],
  ]) assets.set(path, { body: readFileSync(new URL(file, import.meta.url)), type });

  function handle(req, res) {
    if (req.headers.host !== 'localhost:' + port) return res.writeHead(403).end();
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
    const file = assets.get(req.url);
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': file.type + '; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'self'; connect-src 'self' ${sources}; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    }).end(file.body);
  }

  const servers = [];
  async function close() {
    await Promise.all(servers.map(server => new Promise(done => {
      server.close(done);
      server.closeAllConnections();
    })));
  }
  try {
    for (const host of ['127.0.0.1', '::1']) {
      const server = createServer(tls, handle);
      servers.push(server);
      server.listen(port, host);
      await once(server, 'listening');
    }
  } catch (error) {
    await close();
    throw error;
  }
  return close;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const close = await serve();
  console.log('SecureGameLink S1', origin);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
