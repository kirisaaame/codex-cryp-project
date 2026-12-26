import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requestPath, serveAsset } from './assets.mjs';
import { origin, serveHttps } from './loopback-https.mjs';

// Keep the S3 check alongside the game without publishing the prototype directory.
const prototype = new URL('../prototypes/quic-echo/public/', import.meta.url);
const verification = new Map([
  ['/frames', fileURLToPath(new URL('frames.html', prototype))],
  ['/frames.mjs', fileURLToPath(new URL('frames.mjs', prototype))],
  ['/frames.css', fileURLToPath(new URL('style.css', prototype))],
  ['/mark.svg', fileURLToPath(new URL('../web/public/assets/mark.svg', import.meta.url))],
]);

export function serveStatic() {
  return serveHttps((req, res) => {
    const path = requestPath(req, res);
    if (path !== null) return serveAsset(req, res, path, verification);
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const close = await serveStatic();
  console.log(`SecureGameLink 静态 HTTPS ${origin} · QUIC 验证页 ${origin}/frames`);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
