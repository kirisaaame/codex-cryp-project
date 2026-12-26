import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { once } from 'node:events';

export const origin = 'https://localhost:3000';
export const certs = new URL('../local-data/certs/quic/', import.meta.url);

export async function serveHttps(handle, options) {
  return (await listenHttps(handle, options)).close;
}

export async function listenHttps(handle, { port = 3000, dir = certs, sources = 'https://localhost:4433' } = {}) {
  const tls = {
    minVersion: 'TLSv1.3',
    cert: readFileSync(new URL('server.pem', dir)),
    key: readFileSync(new URL('server-key.pem', dir)),
  };

  function handler(req, res) {
    if (req.headers.host !== 'localhost:' + port) return res.writeHead(403).end();
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const allowed = typeof sources === 'function' ? sources() : sources;
    if (!allowed) return res.writeHead(503, { 'Cache-Control': 'no-store' }).end();
    res.setHeader('Content-Security-Policy',
      `default-src 'self'; connect-src 'self' ${allowed}; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    return handle(req, res);
  }

  const servers = [];
  // HTTPS closeAllConnections() misses sockets still waiting for a TLS hello.
  const sockets = new Set();
  async function close() {
    const closed = servers.map(server => new Promise(done => server.close(done)));
    for (const socket of sockets) socket.destroy();
    await Promise.all(closed);
  }
  try {
    for (const host of ['127.0.0.1', '::1']) {
      const server = createServer(tls, handler);
      server.on('connection', socket => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
      });
      servers.push(server);
      server.listen(port, host);
      await once(server, 'listening');
      if (port === 0) port = server.address().port;
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { port, close };
}
