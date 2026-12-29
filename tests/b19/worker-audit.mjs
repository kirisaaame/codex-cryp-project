// Opt-in after npm run chat-noise:build. No changes to the public asset list.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { get } from 'node:https';
import { dirname, join } from 'node:path';
import { requestPath, serveAsset } from '../../server/assets.mjs';
import { certs, listenHttps } from '../../server/loopback-https.mjs';

const output = 'artifacts/b19-worker';
const manifest = 'prototypes/chat-noise/Cargo.toml';
const target = 'wasm32-unknown-unknown';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const cargo = (...args) => execFileSync('cargo', [...args, '--manifest-path', manifest, '--frozen'],
  { encoding: 'utf8', maxBuffer: 8e6, windowsHide: true });

// Include host build dependencies and macros. This is an inventory, not a
// claim that all of these packages end up in the emitted WebAssembly.
function inventory() {
  const { packages } = JSON.parse(cargo('metadata', '--format-version', '1', '--filter-platform', target));
  const tree = cargo('tree', '--target', target, '--edges', 'normal,build',
    '--prefix', 'none', '--format', '{p}');
  const keys = new Set(tree.trim().split(/\r?\n/).map(row => row.split(' ').slice(0, 2).join(' ')));
  const root = packages.find(p => p.name === 'chat-noise' && !p.source);
  assert.ok(root && keys.delete(root.name + ' v' + root.version));
  const notices = [], dependencies = [];
  for (const key of [...keys].sort()) {
    const matches = packages.filter(p => p.name + ' v' + p.version === key);
    assert.equal(matches.length, 1, 'missing or ambiguous Cargo package');
    const [{ name, version, license, manifest_path: file, source }] = matches;
    assert.ok(source?.startsWith('registry+') && license, 'review non-registry or unlicensed dependency');
    const dir = dirname(file);
    const files = readdirSync(dir).filter(n => /^(licen[cs]e|notice|copyright)([.-]|$)/i.test(n)).sort();
    assert.ok(files.length, 'missing notice for ' + key);
    notices.push(key + '  [' + license + ']');
    for (const f of files) {
      const notice = readFileSync(join(dir, f), 'utf8');
      assert.ok(notice.trim());
      notices.push(f + '\n' + notice);
    }
    dependencies.push({ name, version, license, files });
  }
  const licenseCounts = {};
  for (const { license } of dependencies) licenseCounts[license] = (licenseCounts[license] ?? 0) + 1;
  return { dependencies, licenseCounts, notices: notices.join('\n\n') + '\n' };
}

async function checkAssets() {
  const { port, close } = await listenHttps((req, res) => {
    const path = requestPath(req, res);
    if (path !== null) return serveAsset(req, res, path);
  }, { port: 0 });
  const ca = readFileSync(new URL('ca.pem', certs));
  function read(path) {
    return new Promise((resolve, reject) => {
      const req = get({ hostname: 'localhost', port, path, ca, agent: false }, res => {
        const parts = [];
        res.on('data', chunk => parts.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({
          status: res.statusCode, headers: res.headers, body: Buffer.concat(parts),
        }));
      });
      req.setTimeout(5000, () => req.destroy(new Error('asset timeout')));
      req.on('error', reject);
    });
  }
  try {
    const assets = [];
    for (const [path, file, mime] of [
      ['/', 'web/public/index.html', 'text/html'],
      ['/noise/worker.mjs', 'prototypes/chat-noise/worker.mjs', 'text/javascript'],
      ['/noise/chat_noise.js', 'target/b19/pkg/chat_noise.js', 'text/javascript'],
      ['/noise/chat_noise_bg.wasm', 'target/b19/pkg/chat_noise_bg.wasm', 'application/wasm'],
      ['/protocol/chat-v1.schema.json', 'protocol/chat-v1.schema.json', 'application/json'],
    ]) {
      const { status, headers, body } = await read(path);
      assert.equal(status, 200, path);
      assert.equal(headers['content-type'].split(';')[0], mime, path);
      assert.equal(headers['x-content-type-options'], 'nosniff');
      assert.ok(body.length && body.equals(readFileSync(file)), 'unexpected bytes for ' + path);
      const csp = headers['content-security-policy'];
      if (path === '/noise/worker.mjs') {
        assert.equal(csp, "default-src 'none'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'");
      } else {
        assert.ok(csp?.includes("default-src 'self'") && !csp.includes('unsafe-eval'));
      }
      if (mime === 'application/wasm') assert.ok(WebAssembly.validate(body));
      assets.push({ path, mime, bytes: body.length, sha256: digest(body) });
    }
    const hidden = ['/noise/other.js', '/noise/chat_noise.js.map', '/target/b19/pkg/chat_noise.js',
      '/prototypes/chat-noise/worker.mjs', '/prototypes/chat-noise/Cargo.lock',
      '/artifacts/b19-worker/THIRD-PARTY-NOTICES.txt'];
    for (const path of hidden) assert.ok([403, 404].includes((await read(path)).status), path);
    return { assets, hidden: hidden.length };
  } finally { await close(); }
}

const { dependencies, licenseCounts, notices } = inventory();
const { assets, hidden } = await checkAssets();
const lock = digest(readFileSync(join(dirname(manifest), 'Cargo.lock')));
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'THIRD-PARTY-NOTICES.txt'), notices);
writeFileSync(join(output, 'inventory.json'), JSON.stringify({
  target, edges: ['normal', 'build'], lock, dependencies, licenseCounts, assets, hidden,
}, null, 2) + '\n');
console.log(JSON.stringify({ assets: assets.length, hidden, dependencies: dependencies.length, licenseCounts }));
