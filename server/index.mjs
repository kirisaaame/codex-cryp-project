import http from 'node:http';
import https from 'node:https';
import { readFile, stat, mkdir } from 'node:fs/promises';
import { createWriteStream, readFileSync } from 'node:fs';
import { resolve, join, extname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attachWebSocket } from './transport/websocket.mjs';
import { GameService } from './room/game.mjs';
import { createTlsLab } from './security/tls-lab.mjs';
import { allowRequest, selectAddress } from './lan/access.mjs';

const webRoot = fileURLToPath(new URL('../web/', import.meta.url));
const publicRoot = resolve(webRoot, 'public');
const sharedAssets = new Map([
  ['/shared/cards.mjs', new URL('../shared/cards.mjs', import.meta.url)],
  ['/protocol/schema.mjs', new URL('../protocol/schema.mjs', import.meta.url)],
  ['/protocol/replies.mjs', new URL('../protocol/replies.mjs', import.meta.url)],
  ['/protocol/web-demo.schema.json', new URL('../protocol/web-demo.schema.json', import.meta.url)],
  ['/protocol/server-message.schema.json', new URL('../protocol/server-message.schema.json', import.meta.url)],
]);

// Serve browser modules without exposing the repository or the server-side protocol decoder.
function assetPath(path) {
  if (sharedAssets.has(path)) return fileURLToPath(sharedAssets.get(path));
  if (/^\/(game|transport|visualization)\/(?:[\w-]+\/)*[\w-]+\.mjs$/.test(path)) {
    return resolve(webRoot, `.${path}`);
  }
  const file = resolve(publicRoot, `.${path === '/' ? '/index.html' : path}`);
  return file.startsWith(publicRoot + sep) ? file : null;
}

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

export async function createApp({ port = 3000, auditPath = null, lab = true, botDelay = 600, rate = 20, tlsConfig = null, lan = null } = {}) {
  if (lan && (!tlsConfig?.cert || !tlsConfig?.key || typeof lan.token !== 'string' || !/^[a-f0-9]{64}$/.test(lan.token) || !lan.address)) {
    throw new Error('局域网模式需要指定网卡地址、TLS 证书和邀请凭据。');
  }
  const access = { secure: Boolean(tlsConfig),
    lan: lan ? { ...selectAddress(lan.address), token: lan.token } : null };
  const address = access.lan?.address ?? '127.0.0.1';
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
    if (!allowRequest(req, access)) { res.writeHead(403); res.end('Access denied'); return; }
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
        transport: tlsConfig ? 'wss' : 'ws', mode: lan ? 'lan' : 'local', audit_available: Boolean(log) && !auditFailed })); return;
    }
    const asset = assetPath(path);
    if (!asset) { res.writeHead(403); res.end(); return; }
    try {
      if (!(await stat(asset)).isFile() || !mime[extname(asset)]) throw new Error('not found');
      const body = await readFile(asset);
      res.writeHead(200, { 'Content-Type': mime[extname(asset)], 'Content-Length': body.length, 'Cache-Control': 'no-cache' }); res.end(req.method === 'HEAD' ? undefined : body);
    } catch { res.writeHead(404); res.end('Not found'); }
  };
  const server = tlsConfig ? https.createServer({ ...tlsConfig, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }, handler) : http.createServer(handler);
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  const closeWebSocket = attachWebSocket(server, game, access);
  try { await new Promise((yes, no) => { server.once('error', no); server.listen(port, address, yes); }); }
  catch (error) { closeWebSocket(); game.close(); await tlsLab?.close(); log?.end(); throw error; }
  return { server, game, tlsLab, url: new URL(`${tlsConfig ? 'https' : 'http'}://${address}:${server.address().port}`).origin,
    async close() {
      closeWebSocket(); game.close();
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
