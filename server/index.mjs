import http from 'node:http';
import https from 'node:https';
import { mkdir } from 'node:fs/promises';
import { createWriteStream, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { requestPath, serveAsset } from './assets.mjs';
import { attachWebSocket } from './transport/websocket.mjs';
import { GameService } from './room/game.mjs';
import { createTlsLab } from './security/tls-lab.mjs';
import { allowRequest, lanPeer, selectAddress } from './lan/access.mjs';

export async function createApp({ port = 3000, auditPath = null, lab = true, botDelay = 600, rate = 20, tlsConfig = null, lan = null } = {}) {
  if (lan && (!tlsConfig?.cert || !tlsConfig?.key || typeof lan.token !== 'string' || !/^[a-f0-9]{64}$/.test(lan.token) || !lan.address)) {
    throw new Error('局域网模式需要指定网卡地址、TLS 证书和邀请凭据。');
  }
  const access = { secure: Boolean(tlsConfig),
    lan: lan ? { ...selectAddress(lan.address), token: lan.token, gate: lan.gate } : null };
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
    // Only the local launcher can redeem a room code before it has a browser cookie.
    if (lan?.gate && req.url === '/api/lan/seat' && req.method === 'POST' &&
        req.headers.origin === 'https://' + req.headers.host && lanPeer(req, access)) {
      return lan.gate.claim(req, res);
    }
    if (!allowRequest(req, access)) { res.writeHead(403); res.end('Access denied'); return; }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'");
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    const path = requestPath(req, res);
    if (path === null) return;
    if (path === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'ok', protocol: 'web-demo/1', rooms: game.rooms.size,
        connections: [...game.clients.values()].filter(c => !c.bot).length, tls_lab: Boolean(tlsLab),
        transport: tlsConfig ? 'wss' : 'ws', mode: lan ? 'lan' : 'local', audit_available: Boolean(log) && !auditFailed })); return;
    }
    return serveAsset(req, res, path);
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
