import { spawn } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { rustBinary } from './harness.mjs';
import { labCerts, listenExperiment } from './serve.mjs';
import { parseObservation } from './evidence/records.mjs';
import { createEvidence } from './evidence/store.mjs';
import { startup } from './startup.mjs';

const fixtures = Object.freeze({
  normal: 'trusted', cert_untrusted: 'untrusted', cert_hostname: 'hostname',
  duplicate_request: 'trusted', forged_value: 'trusted',
});
export const scenarios = Object.freeze(Object.keys(fixtures));

export function checkLoopback(results) {
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1'];
  if (!results.length || !results.every(r => local.includes(r.address))) {
    throw new Error('localhost 含非回环地址或无法确认地址。');
  }
}

function checkPort(port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || port === 443) throw new Error('无效端口。');
}

// The child owns both UDP sockets from allocation through shutdown. Its stdin
// pipe doubles as a parent-liveness signal, including on launcher termination.
function startChild(spawnRust, config, page, udp, seen, emit) {
  const { scenario, run_id } = config;
  const gate = startup({ config, page, udp, seen });
  const env = { ...process.env };
  delete env.SSLKEYLOGFILE;
  const child = spawnRust(rustBinary, ['--stop-on-stdin', '--isolate', String(page), String(udp), scenario, run_id],
    { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const ready = Promise.withResolvers();
  const exited = new Promise(resolve => child.once('close', resolve));
  let published = false, stopped = false;
  child.once('error', ready.reject);
  child.stdin.on('error', ready.reject);
  const output = createInterface({ input: child.stdout });
  output.on('line', line => {
    if (line === 'event=stopped') stopped = true;
    if (!published) {
      try {
        const port = gate.observe(line);
        if (port) ready.resolve(port);
      } catch (error) { ready.reject(error); }
    }
    emit('rust', { pid: child.pid, ...parseObservation(line) });
  });
  exited.then(() => ready.reject(new Error('Rust 在就绪前退出。')));
  async function close() {
    if (!child.stdin.destroyed) child.stdin.end();
    let forced = false;
    const deadline = setTimeout(() => { forced = child.kill(); }, 2200);
    try {
      const code = await exited;
      return { code, forced, stopped };
    } finally { clearTimeout(deadline); }
  }
  function confirm() {
    gate.confirm(child);
    published = true;
  }
  return { pid: child.pid, ready: ready.promise, exited, close, confirm };
}

async function run(config, { signal: cancel, tcpPort, udpPort, onEvent, spawnRust, seen, timeoutMs }, publish) {
  const failure = new AbortController();
  const signal = AbortSignal.any([cancel, failure.signal]);
  const emit = (event, fields) => onEvent({ ...config, event, ...fields });
  signal.throwIfAborted();
  checkLoopback(await lookup('localhost', { all: true }));
  signal.throwIfAborted();
  const leaf = new URL('../' + config.fixture + '/server.pem', labCerts);
  const fingerprint = new X509Certificate(readFileSync(leaf)).fingerprint256;
  const page = await listenExperiment(tcpPort);
  let child, expected = false, outcome;
  const aborted = Promise.withResolvers();
  signal.addEventListener('abort', aborted.resolve, { once: true });
  try {
    emit('https', { tcpPort: page.port });
    signal.throwIfAborted();
    child = startChild(spawnRust, config, page.port, udpPort, seen, (event, fields) => {
      // An observer runs inside a stream callback. Route its failure back
      // through the lifecycle so the child and page still reach cleanup.
      try { emit(event, fields); }
      catch (error) { failure.abort(error); }
    });
    const timeout = AbortSignal.timeout(timeoutMs);
    const deadline = new Promise((_, reject) => {
      timeout.addEventListener('abort', () => reject(new Error('Rust 启动超时。')), { once: true });
    });
    const port = await Promise.race([child.ready, aborted.promise, deadline]);
    signal.throwIfAborted();
    child.confirm();
    const origin = 'https://localhost:' + page.port;
    const endpoint = 'https://localhost:' + port + '/game';
    const details = { pid: child.pid, tcpPort: page.port, udpPort: port, origin, endpoint, fingerprint };
    page.publish(port, config);
    emit('running', details);
    signal.throwIfAborted();
    publish({ ...config, ...details });
    await Promise.race([child.exited, aborted.promise]);
    expected = cancel.aborted;
  } finally {
    signal.removeEventListener('abort', aborted.resolve);
    const [exit] = await Promise.all([child?.close(), page.close()]);
    outcome = { code: null, stopped: false, forced: false, ...exit,
      expected: expected && exit?.code === 0 && exit.stopped && !exit.forced };
    emit('closed', outcome);
    failure.signal.throwIfAborted();
  }
  return outcome;
}

// One launcher owns one active run. Queue transitions behind *cleanup*, not
// just readiness, so a late callback can never close the next run's handles.
export function createLauncher({ onEvent = () => {}, spawnRust = spawn, evidence, timeoutMs = 6000 } = {}) {
  const seen = new Set();
  return launcherQueue(async (config, { tcpPort, udpPort, signal }, publish) => {
    const audit = createEvidence(config, evidence);
    audit.record({ event: 'preparing' });
    const observe = event => {
      audit.record(event);
      onEvent(event);
    };
    try {
      const result = await run(config, { tcpPort, udpPort, signal, onEvent: observe, spawnRust, seen, timeoutMs }, publish);
      return { ...result, evidence: audit.finish() };
    } catch (error) {
      audit.record({ event: signal.aborted ? 'aborted' : 'failed' });
      audit.finish();
      throw error;
    }
  }, true);
}

export function launcherQueue(execute, allowPorts = false) {
  let controller, pending = Promise.resolve();
  function stop() {
    controller?.abort();
    return pending;
  }
  async function start(scenario, options = {}) {
    if (!scenarios.includes(scenario)) throw new Error('未知实验场景。');
    const { tcpPort = 0, udpPort = 0, signal, ...extra } = options;
    if (Object.keys(extra).length || (!allowPorts && ('tcpPort' in options || 'udpPort' in options)))
      throw new Error('不接受额外启动配置。');
    checkPort(tcpPort);
    checkPort(udpPort);
    signal?.throwIfAborted();
    const previous = stop();
    controller = new AbortController();
    const cancel = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const config = Object.freeze({ scenario, fixture: fixtures[scenario], run_id: randomUUID() });
    const ready = Promise.withResolvers();
    const closed = previous.then(() => execute(config, { tcpPort, udpPort, signal: cancel },
      details => ready.resolve(Object.freeze({ ...details, closed }))));
    pending = closed.catch(error => { ready.reject(error); });
    return ready.promise;
  }
  return { start, stop };
}
