import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { requestPath, serveAsset } from '../assets.mjs';
import { listenHttps } from '../loopback-https.mjs';
import { labDirectory } from '../security/quic-certs.mjs';
import { labCerts } from '../../prototypes/quic-echo/serve.mjs';
import { checkLoopback, launcherQueue } from '../../prototypes/quic-echo/isolation.mjs';
import { business, roomGate } from './gate.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const helper = join(root, 'tests/s6/ctrl_c.py');

async function listen() {
  let source, module;
  const page = await listenHttps((req, res) => {
    const path = requestPath(req, res);
    if (path === null) return;
    if (path !== '/transport/endpoint.mjs') return serveAsset(req, res, path);
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : module);
  }, { port: 0, dir: labCerts, sources: () => source });
  return { ...page, publish(port, experiment) {
    if (source) throw new Error('端点已发布');
    source = 'https://localhost:' + port;
    module = 'export const endpoint = ' + JSON.stringify(source + '/game') +
      ';\nexport const experiment = Object.freeze(' + JSON.stringify(experiment) + ');\n';
  } };
}

async function prepare(config, args, temp) {
  const { scenario, run_id } = config;
  if (!business(scenario)) return { scenario, experiment_run_id: null, room_id: null };
  const doc = JSON.parse(await readFile(join(root, 'tests/fixtures/F-NORMAL.json'), 'utf8'));
  const identity = { scenario, experiment_run_id: run_id, room_id: randomUUID() };
  Object.assign(doc.state, identity);
  temp.dir = await mkdtemp(join(tmpdir(), 'sgl-room-'));
  const file = join(temp.dir, 'opening.json');
  await writeFile(file, JSON.stringify(doc), { flag: 'wx', mode: 0o600 });
  temp.file = file;
  args.push('--scenario', scenario, '--experiment-run', run_id, '--fixture', file);
  return identity;
}

async function clear(temp) {
  if (temp.file) {
    await unlink(temp.file);
    delete temp.file;
  }
  if (temp.dir) {
    await rmdir(temp.dir);
    delete temp.dir;
  }
}

async function execute(config, signal, publish, seen, observe) {
  const { fixture, scenario, run_id } = config;
  signal.throwIfAborted();
  checkLoopback(await lookup('localhost', { all: true }));
  const alias = 'B17-' + randomBytes(10).toString('hex');
  const base = join(root, 'artifacts/b17');
  const dir = join(base, alias);
  await mkdir(base, { recursive: true });
  await mkdir(dir);
  const temp = {};
  const report = { alias, scenario, fixture, published: false, stopped: false, forced: false };
  let page, child, exit, published = false, requested = false;
  const cancel = Promise.withResolvers();
  signal.addEventListener('abort', cancel.resolve, { once: true });
  try {
    signal.throwIfAborted();
    const certDir = 'local-data/certs/' + labDirectory + '/' + fixture;
    const args = ['--port', '0', '--certs', certDir];
    const experiment = await prepare(config, args, temp);
    const leaf = await readFile(join(root, certDir, 'server.pem'));
    const fingerprint = fixture === 'corrupt' ? null :
      new X509Certificate(leaf).fingerprint256.replaceAll(':', '').toLowerCase();
    report.fingerprint = fingerprint;
    page = await listen();
    report.tcpPort = page.port;
    const gate = roomGate(config, page.port, fingerprint, seen);
    const ready = Promise.withResolvers();
    const env = { ...process.env, SGL_QUIC_ISOLATION: [page.port, run_id, scenario, fixture].join(',') };
    delete env.SSLKEYLOGFILE;
    signal.throwIfAborted();
    child = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-u', helper, ...args],
      { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    exit = new Promise(resolve => child.once('close', resolve));
    exit.then(() => ready.reject(new Error('隔离服务就绪前退出')));
    child.on('error', ready.reject);
    child.stdin.on('error', ready.reject);
    let fault;
    createInterface({ input: child.stdout }).on('line', line => {
      if (line === 'event=stopped') report.stopped = true;
      if (line === 'event=forced') report.forced = true;
      try {
        observe(alias, line);
        // A typed Rust startup failure is already exiting. Let close deliver
        // its own status. Sending Ctrl+C now could replace exit 1 on Windows.
        if (!published && line.startsWith('event=startup_error ')) {
          fault ??= new Error('隔离启动失败');
          return;
        }
        if (!published) {
          if (gate.observe(line)) setImmediate(ready.resolve);
        } else if (/^event=(?:room_config|room_init|room_ready|isolation|instance|ready|policy|startup_error)\b/.test(line)) {
          throw new Error('隔离端点重复发布');
        }
      } catch (error) {
        fault ??= error;
        cancel.resolve();
      }
    });
    const timer = setTimeout(() => ready.reject(new Error('隔离启动超时')), 8000);
    try { await Promise.race([ready.promise, cancel.promise]); }
    finally { clearTimeout(timer); }
    signal.throwIfAborted();
    if (fault) throw fault;
    await clear(temp);
    signal.throwIfAborted();
    const details = gate.confirm(child);
    report.udpPort = details.udpPort;
    page.publish(details.udpPort, experiment);
    report.published = published = true;
    publish({ ...config, ...details, alias, experiment: Object.freeze(experiment), fingerprint,
      tcpPort: page.port, origin: 'https://localhost:' + page.port });
    await Promise.race([exit, cancel.promise]);
    requested = signal.aborted && child.exitCode === null;
    if (fault) throw fault;
  } finally {
    signal.removeEventListener('abort', cancel.resolve);
    const start = performance.now();
    // EOF tells the supervisor to signal only its own child and wait for it.
    child?.stdin.end();
    const [code] = await Promise.all([exit, page?.close(), clear(temp)]);
    report.exit = code ?? null;
    report.elapsed_ms = Math.ceil(performance.now() - start);
    report.expected = requested && code === 0 && !report.forced && report.stopped && report.elapsed_ms <= 3000;
    await writeFile(join(dir, 'lifecycle.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
  return report;
}

// The optional observer is a local test collector. Never expose the pipe to HTTP.
export function createLauncher(observe = () => {}) {
  const seen = new Set();
  return launcherQueue((config, { signal }, publish) => execute(config, signal, publish, seen, observe));
}

// Process-only S7-06 checks, deliberately separate from the five game choices.
export function diagnostic(fixture, observe) {
  if (!['expired', 'future', 'corrupt', 'mismatch'].includes(fixture)) throw new Error('未知诊断预设');
  return launcherQueue((config, { signal }, publish) => {
    if (config.scenario !== 'normal') throw new Error('诊断不可指定实验场景');
    return execute({ ...config, fixture }, signal, publish, new Set(), observe);
  });
}
