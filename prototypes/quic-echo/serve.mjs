import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { certs, origin, listenHttps, serveHttps } from '../../server/loopback-https.mjs';
import { labDirectory } from '../../server/security/quic-certs.mjs';
import { ports } from './certificate-evidence.mjs';

export { certs, origin };
export const labCerts = new URL('../' + labDirectory + '/trusted/', certs);

function loadAssets() {
  const assets = new Map();
  for (const [path, file, type] of [
    ['/', 'public/index.html', 'text/html'],
    ['/frames', 'public/frames.html', 'text/html'],
    ['/frames.css', 'public/style.css', 'text/css'],
    ['/frames.mjs', 'public/frames.mjs', 'text/javascript'],
    ...['endpoint', 'frame', 'index', 'session', 'trace', 'webtransport', 'websocket'].map(name =>
      ['/transport/' + name + '.mjs', '../../web/transport/' + name + '.mjs', 'text/javascript']),
    ...['schema.mjs', 'strict.mjs', 'replies.mjs', 'server-message.schema.json', 'web-demo.schema.json'].map(name =>
      ['/protocol/' + name, '../../protocol/' + name, name.endsWith('.json') ? 'application/json' : 'text/javascript']),
    ['/echo.mjs', 'public/echo.mjs', 'text/javascript'],
    ['/probe.mjs', 'public/probe.mjs', 'text/javascript'],
    ['/style.css', 'public/style.css', 'text/css'],
    ['/mark.svg', '../../web/public/assets/mark.svg', 'image/svg+xml'],
  ]) assets.set(path, { body: readFileSync(new URL(file, import.meta.url)), type });

  return assets;
}

function handler(assets) {
  return (req, res) => {
    const file = assets.get(req.url);
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': file.type + '; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end(file.body);
  };
}

export async function serve({ lab = false, wrongOrigin = false } = {}) {
  const port = lab && wrongOrigin ? 3001 : 3000;
  const dir = lab ? labCerts : certs;
  const sources = lab ? Object.values(ports).map(port => 'https://localhost:' + port).join(' ') : undefined;
  return serveHttps(handler(loadAssets()), { port, dir, sources });
}

export async function listenExperiment(port) {
  const assets = loadAssets();
  for (const path of ['/', '/echo.mjs', '/probe.mjs', '/style.css']) assets.delete(path);
  let source;
  const page = await listenHttps(handler(assets), { port, dir: labCerts, sources: () => source });
  function publish(udpPort, experiment) {
    if (source || !Number.isInteger(udpPort) || udpPort < 1 || udpPort > 65535) throw new Error('Invalid experiment port');
    source = 'https://localhost:' + udpPort;
    assets.set('/transport/endpoint.mjs', {
      type: 'text/javascript',
      body: 'export const endpoint = ' + JSON.stringify(source + '/game') + ';\n'
        + 'export const experiment = Object.freeze(' + JSON.stringify(experiment) + ');\n',
    });
  }
  return { ...page, publish };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const close = await serve();
  console.log('SecureGameLink S1', origin);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
