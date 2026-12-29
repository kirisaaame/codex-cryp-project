import { readFile, stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('../web/', import.meta.url));
const publicRoot = resolve(webRoot, 'public');
const sharedAssets = new Map([
  ['/protocol/chat-v1.schema.json', new URL('../protocol/chat-v1.schema.json', import.meta.url)],
  ['/shared/cards.mjs', new URL('../shared/cards.mjs', import.meta.url)],
  ['/protocol/schema.mjs', new URL('../protocol/schema.mjs', import.meta.url)],
  ['/protocol/replies.mjs', new URL('../protocol/replies.mjs', import.meta.url)],
  ['/protocol/strict.mjs', new URL('../protocol/strict.mjs', import.meta.url)],
  ['/protocol/web-demo.schema.json', new URL('../protocol/web-demo.schema.json', import.meta.url)],
  ['/protocol/server-message.schema.json', new URL('../protocol/server-message.schema.json', import.meta.url)],
]);

// Serve browser modules without exposing the repository or the server-side protocol decoder.
function assetPath(path) {
  if (/[\\:\0]/.test(path)) return null;
  if (sharedAssets.has(path)) return fileURLToPath(sharedAssets.get(path));
  if (/^\/(game|transport|visualization|chat)\/(?:[\w-]+\/)*[\w-]+\.mjs$/.test(path)) {
    return resolve(webRoot, `.${path}`);
  }
  const file = resolve(publicRoot, `.${path === '/' ? '/index.html' : path}`);
  return file.startsWith(publicRoot + sep) ? file : null;
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export function requestPath(req, res) {
  try {
    return decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end();
    return null;
  }
}

export async function serveAsset(req, res, path, extra) {
  const asset = extra?.get(path) ?? assetPath(path);
  if (!asset) return res.writeHead(403).end();
  const type = mime[extname(asset)];
  if (!type) return res.writeHead(404).end('Not found');
  try {
    const info = await stat(asset);
    if (!info.isFile()) return res.writeHead(404).end('Not found');
    const body = req.method === 'HEAD' ? undefined : await readFile(asset);
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': body?.length ?? info.size,
      'Cache-Control': 'no-cache',
    }).end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}
