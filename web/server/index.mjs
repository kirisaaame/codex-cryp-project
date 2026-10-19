import http from 'node:http';
import https from 'node:https';
import { readFile, stat, mkdir } from 'node:fs/promises';
import { createWriteStream, readFileSync } from 'node:fs';
import { resolve, join, extname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { GameService } from './game.mjs';
import { createTlsLab } from './tls-lab.mjs';

const publicRoot = fileURLToPath(new URL('../public/', import.meta.url));
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

export async function createApp({ port = 3000, auditPath = null, lab = true, botDelay = 600, rate = 20, tlsConfig = null } = {}) {
  const tlsLab = lab ? await createTlsLab() : null;
  let log;
  let auditFailed = false;
  if (auditPath) {
    await mkdir(resolve(auditPath, '..'), { recursive: true });
    log = createWriteStream(auditPath, { flags: 'a' }); log.on('error', () => { auditFailed = true; });
  }
  const game = new GameService({ certificateProbe: kind => {
    if (!tlsLab) throw new Error('TLS lab unavailable'); return tlsLab.probe(kind);
  }, audit: record => { if (log && !auditFailed && log.writableLength < 1024 * 1024) log.write(JSON.stringify(record) + '\n'); else if (log) auditFailed = true; }, botDelay, rate });
  const handler = async (req, res) => {
    const allowedHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host ?? '');
    if (!allowedHost) { res.writeHead(403); res.end('Loopback only'); return; }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'");
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    let path;
    try { path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { res.writeHead(400); res.end(); return; }
    if (path === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'ok', protocol: 'web-demo/1', rooms: game.rooms.size,
        connections: [...game.clients.values()].filter(c => !c.bot).length, tls_lab: Boolean(tlsLab),
        transport: tlsConfig ? 'wss' : 'ws', audit_available: Boolean(log) && !auditFailed })); return;
    }
    const special = { '/shared/cards.mjs': new URL('../shared/cards.mjs', import.meta.url),
      '/protocol/server-message.schema.json': new URL('../../docs/protocol/server-message.schema.json', import.meta.url) };
    const asset = special[path] ? fileURLToPath(special[path]) : resolve(publicRoot, `.${path === '/' ? '/index.html' : path}`);
    if (!special[path] && !asset.startsWith(resolve(publicRoot) + sep)) { res.writeHead(403); res.end(); return; }
    try {
      if (!(await stat(asset)).isFile() || !mime[extname(asset)]) throw new Error('not found');
      const body = await readFile(asset);
      res.writeHead(200, { 'Content-Type': mime[extname(asset)], 'Content-Length': body.length, 'Cache-Control': 'no-cache' }); res.end(req.method === 'HEAD' ? undefined : body);
    } catch { res.writeHead(404); res.end('Not found'); }
  };
  const server = tlsConfig ? https.createServer({ ...tlsConfig, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }, handler) : http.createServer(handler);
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const expectedOrigin = `${tlsConfig ? 'https' : 'http'}://${req.headers.host}`;
    if (req.url !== '/socket' || !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host ?? '')
      || (req.headers.origin && req.headers.origin !== expectedOrigin)
      || wss.clients.size >= 32) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });
  wss.on('connection', ws => {
    const client = game.register(msg => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const body = JSON.stringify(msg);
      if (Buffer.byteLength(body) > 65536 || ws.bufferedAmount > 1024 * 1024) { ws.close(1008, 'Output limit'); return; }
      ws.send(body);
    }, () => ws.close(1000, 'Session ended'));
    let alive = true;
    const deadline = setTimeout(() => { if (!client.hello) ws.close(1008, 'Hello timeout'); }, 5000); deadline.unref();
    const joinDeadline = setTimeout(() => { if (!client.roomId && !client.probing) ws.close(1000, 'Idle lobby'); }, 120000); joinDeadline.unref();
    const heartbeat = setInterval(() => { if (!alive) ws.terminate(); else { alive = false; ws.ping(); } }, 15000); heartbeat.unref();
    ws.on('pong', () => { alive = true; });
    ws.on('message', (bytes, binary) => {
      if (binary) { game.protocolError(client, null, 'MALFORMED_MESSAGE', 'decode', true); return; }
      game.receive(client, bytes.toString('utf8'));
    });
    ws.on('error', () => {});
    ws.on('close', () => { clearTimeout(deadline); clearTimeout(joinDeadline); clearInterval(heartbeat); game.disconnect(client); });
  });
  try { await new Promise((yes, no) => { server.once('error', no); server.listen(port, '127.0.0.1', yes); }); }
  catch (error) { game.close(); await tlsLab?.close(); log?.end(); throw error; }
  return { server, game, tlsLab, url: `${tlsConfig ? 'https' : 'http'}://127.0.0.1:${server.address().port}`,
    async close() {
      for (const ws of wss.clients) ws.terminate(); game.close(); wss.close();
      for (const socket of sockets) socket.destroy();
      await new Promise(done => server.close(done)); await tlsLab?.close();
      if (log) await new Promise(done => log.end(done));
    } };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const cert = process.env.SGL_TLS_CERT, key = process.env.SGL_TLS_KEY;
  if (Boolean(cert) !== Boolean(key)) throw new Error('SGL_TLS_CERT 和 SGL_TLS_KEY 必须同时提供。');
  const app = await createApp({ port: Number(process.env.PORT || 3000), auditPath: join('artifacts', 'logs', `web-${Date.now()}.jsonl`),
    tlsConfig: cert ? { cert: readFileSync(cert), key: readFileSync(key) } : null });
  console.log(`SecureGameLink Web Demo: ${app.url}`);
  console.log('默认仅限本机。HTTP/WS 未加密；TLS 实验为独立本机验证探针。');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
}
