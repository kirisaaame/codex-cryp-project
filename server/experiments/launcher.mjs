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
import { readiness } from './readiness.mjs';
import { supervisorReader } from './supervisor.mjs';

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
  const report = { alias, scenario, fixture, published: false, stopped: false, forced: false, timeline: [] };
  const epoch = performance.now();
  // Only fixed names and monotonic offsets. Never persist a line, an exception
  // message, an abort reason, a PID, or temporary paths.
  const mark = stage => report.timeline.push({ stage, ms: Math.ceil(performance.now() - epoch) });
  mark('prepare');
  let page, child, exit, ready, published = false, requested = false;
  const cancel = Promise.withResolvers();
  const abort = () => {
    mark(published ? 'stop_requested' : 'startup_cancelled');
    cancel.resolve();
  };
  signal.addEventListener('abort', abort, { once: true });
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
    mark('https_bound');
    report.tcpPort = page.port;
    const gate = roomGate(config, page.port, fingerprint, seen);
    const env = { ...process.env, SGL_QUIC_ISOLATION: [page.port, run_id, scenario, fixture].join(',') };
    delete env.SSLKEYLOGFILE;
    signal.throwIfAborted();
    mark('spawn');
    // Same-host wall origin for diagnostics only. Never persist the origin.
    const origin = Date.now();
    env.SGL_SPAWN_MS = String(origin);
    ready = readiness(mark);
    report.readiness = ready.report;
    const offsets = report.startup_ms = {};
    function received(key) {
      if (offsets[key] !== undefined) return;
      offsets[key] = Date.now() - origin;
      if (Math.abs(offsets[key] - ready.elapsed()) > 20) report.clockSkew = true;
    }
    // The supervisor uses only the standard library. Don't load site hooks
    // or user-installed packages in the startup path.
    child = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-S', '-u', helper, ...args],
      { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    report.readiness.spawn_ms = ready.elapsed();
    mark('spawn_returned');
    createInterface({ input: child.stderr }).on('line', supervisorReader(report, mark, ready.elapsed, () => {
      if (signal.aborted || ready.expired() || !child.stdin.writable) return;
      ready.progress('supervisor_ready');
      if (!ready.report.outcome) child.stdin.write('1');
    }, received));
    exit = new Promise(resolve => child.once('close', (code, sig) => {
      mark(sig ? 'supervisor_signal' : 'supervisor_exit');
      resolve(code);
    }));
    exit.then(() => ready.fail(new Error('隔离服务就绪前退出')));
    child.on('error', error => { mark('spawn_error'); ready.fail(error); });
    child.stdin.on('error', error => { mark('stdin_error'); ready.fail(error); });
    let fault;
    createInterface({ input: child.stdout }).on('line', line => {
      if (line.startsWith('room_pid=')) received('pid_received');
      else if (line.startsWith('event=') && line !== 'event=forced') received('stdout_received');
      if (line === 'event=stopped') { report.stopped = true; mark('stopped'); }
      if (line === 'event=forced') { report.forced = true; mark('forced'); }
      try {
        observe(alias, line);
        if (!published && ready.report.outcome !== 'ready' && ready.expired()) return;
        // A typed Rust startup failure is already exiting. Let close deliver
        // its own status. Sending Ctrl+C now could replace exit 1 on Windows.
        if (!published && line.startsWith('event=startup_error ')) {
          ready.progress(/^event=startup_error reason=(certificate_io|key_mismatch)$/.exec(line)?.[1] ?? 'startup_error');
          fault ??= new Error('隔离启动失败');
          return;
        }
        if (!published) {
          const complete = gate.observe(line);
          if (complete) report.udpPort = Number(new URL(line.slice('event=ready url='.length)).port);
          ready.progress(/^event=(room_config|room_init|isolation|room_ready|instance|policy|ready)\b/.exec(line)?.[1] ?? 'room_spawned');
        } else if (/^event=(?:room_config|room_init|room_ready|isolation|instance|ready|policy|startup_error)\b/.test(line)) {
          throw new Error('隔离端点重复发布');
        }
      } catch (error) {
        if (!fault) mark(published ? 'runtime_error' : 'gate_error');
        fault ??= error;
        ready.fail(error);
        cancel.resolve();
      }
    });
    await Promise.race([ready.promise, cancel.promise]);
    signal.throwIfAborted();
    if (fault) throw fault;
    await clear(temp);
    signal.throwIfAborted();
    if (fault) throw fault;
    const details = gate.confirm(child);
    report.udpPort = details.udpPort;
    page.publish(details.udpPort, experiment);
    report.published = published = true;
    mark('published');
    publish({ ...config, ...details, alias, experiment: Object.freeze(experiment), fingerprint,
      tcpPort: page.port, origin: 'https://localhost:' + page.port });
    await Promise.race([exit, cancel.promise]);
    requested = signal.aborted && child.exitCode === null;
    if (fault) throw fault;
  } catch (error) {
    mark(published ? 'runtime_failed' : 'unpublished');
    // Give callers even a pre-PID failure alias without exposing the raw cause.
    if (signal.aborted && error === signal.reason) throw error;
    if (ready?.report.outcome === 'timeout') {
      throw Object.assign(new Error('隔离启动超时 ' + alias), { code: 'ROOM_READY_TIMEOUT', alias });
    }
    throw Object.assign(new Error('隔离启动或运行失败 ' + alias, { cause: error }), { alias });
  } finally {
    ready?.cancel();
    signal.removeEventListener('abort', abort);
    const start = performance.now();
    // EOF tells the supervisor to signal only its own child and wait for it.
    if (child && !child.stdin.destroyed) { mark('stdin_end'); child.stdin.end(); }
    // A cancelled child may still need its fixture before registering for
    // Ctrl+C. On this path only remove a pending fixture after child exit.
    const [code] = await Promise.all([exit, page?.close()]);
    await clear(temp);
    report.exit = code ?? null;
    mark('cleanup_done');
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
