import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { projectEnvironment, projectRecord, uuid } from './records.mjs';
import { traceIndex } from './trace-index.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';
const source = path => readFileSync(new URL(path, import.meta.url));
const header = Buffer.from('{"format":"sgl-quic-log-v1"}\n');

// Check the bytes actually present before publishing the final index. Avoid
// loading an entire long session into memory again on shutdown.
function fileDigest(path) {
  const fd = openSync(path, 'r');
  try {
    const hash = createHash('sha256'), chunk = Buffer.allocUnsafe(65536);
    let size;
    while ((size = readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, size));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

function environment(config, firefox) {
  const files = ['records.mjs', 'trace-index.mjs', 'store.mjs', '../isolation.mjs', '../startup.mjs', '../src/main.rs',
    '../src/observation.rs', '../src/session.rs', '../../../crates/sgl-transport/src/server.rs',
    '../../../crates/sgl-transport/src/session.rs'];
  const lock = source('../../../package-lock.json');
  return projectEnvironment({
    ...config, launcher_pid: process.pid, platform: process.platform, arch: process.arch,
    node: process.versions.node, firefox, playwright: JSON.parse(lock).packages['node_modules/playwright'].version,
    protocol: 1, ruleset: 'coop-demo-v1', provider: 'ring',
    npm_lock_sha256: sha256(lock), cargo_lock_sha256: sha256(source('../../../Cargo.lock')),
    source_sha256: sha256(Buffer.concat(files.map(source))),
  });
}

function directory(path) {
  mkdirSync(path, { recursive: true });
  if (!lstatSync(path).isDirectory()) throw new Error('Unsafe evidence directory');
}

// Only the five marked files in logs/ are disposable. Never enumerate or
// rotate experiments, performance samples or files belonging to the WS demo.
function diagnosticLog(root, maxBytes) {
  const path = n => join(root, 'logs', 'quic-' + n + '.jsonl');
  function owned(n) {
    const stat = lstatSync(path(n), { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe log path');
    const fd = openSync(path(n), 'r');
    try {
      const bytes = Buffer.alloc(header.length);
      readSync(fd, bytes);
      if (!bytes.equals(header)) throw new Error('Unmarked log');
    } finally { closeSync(fd); }
    return stat.size;
  }
  directory(join(root, 'logs'));
  return line => {
    const bytes = Buffer.byteLength(line);
    if (header.length + bytes > maxBytes) throw new Error('Record exceeds limit');
    let size = owned(0);
    if (size && size + bytes > maxBytes) {
      const sizes = [0, 1, 2, 3, 4].map(owned);
      if (sizes[4]) unlinkSync(path(4));
      for (let n = 3; n >= 0; --n) if (sizes[n]) renameSync(path(n), path(n + 1));
      size = 0;
    }
    if (!size) writeFileSync(path(0), header, { flag: 'wx' });
    appendFileSync(path(0), line);
  };
}

export function createEvidence(config, {
  root = 'artifacts', firefox = null, maxBytes = 10 * 1024 * 1024, warn = console.error,
} = {}) {
  const { run_id } = config;
  if (!uuid(run_id)) throw new Error('Invalid run_id');
  const start = process.hrtime.bigint();
  const dir = join(root, 'quic', run_id);
  const index = traceIndex(run_id);
  const digest = createHash('sha256');
  let envHash, writeLog, unavailable = false, logFailed = false;
  function warning(stage) {
    const message = '证据不完整 · ' + run_id + ' · ' + stage + '。请检查磁盘空间、目录权限和日志文件。';
    try { warn(message); } catch { console.error(message); }
  }
  try {
    directory(join(root, 'quic'));
    mkdirSync(dir);
    const env = json(environment(config, firefox));
    envHash = sha256(env);
    writeFileSync(join(dir, 'environment.json'), env, { flag: 'wx' });
    writeFileSync(join(dir, 'events.jsonl'), '', { flag: 'wx' });
  } catch {
    unavailable = true;
    warning('创建运行目录或环境摘要失败');
  }

  function record(event) {
    if (unavailable) return;
    try {
      const row = projectRecord({ ...event, run_id, at: new Date().toISOString(),
        elapsed_us: Number((process.hrtime.bigint() - start) / 1000n) });
      const line = JSON.stringify(row) + '\n';
      appendFileSync(join(dir, 'events.jsonl'), line);
      digest.update(line);
      index.add(row);
      if (!logFailed) {
        try {
          writeLog ??= diagnosticLog(root, maxBytes);
          writeLog(line);
        } catch {
          logFailed = true;
          warning('普通日志写入或轮转失败');
        }
      }
    } catch {
      unavailable = true;
      warning('证据记录校验或写入失败');
    }
  }

  function finish() {
    if (!unavailable) {
      try {
        const summary = index.finish();
        if (logFailed) {
          summary.coverage = 'incomplete';
          summary.gaps.push('log_write');
        }
        const manifest = { ...summary, events_sha256: digest.digest('hex'), environment_sha256: envHash };
        if (fileDigest(join(dir, 'events.jsonl')) !== manifest.events_sha256
            || fileDigest(join(dir, 'environment.json')) !== envHash) throw new Error('Evidence changed');
        writeFileSync(join(dir, 'index.tmp'), json(manifest), { flag: 'wx' });
        renameSync(join(dir, 'index.tmp'), join(dir, 'index.json'));
        return { coverage: summary.coverage, failures: summary.failures, gaps: summary.gaps };
      } catch { warning('落盘校验或写入索引失败'); }
    }
    return { coverage: 'incomplete', gaps: ['storage'], failures: null };
  }
  return { record, finish };
}

// Reconstruct the portable document from verified, whitelisted input. Never
// copy a directory, a caller-supplied filename, or persisted index metadata.
export function exportEvidence(run_id, root = 'artifacts') {
  if (!uuid(run_id)) throw new Error('Invalid run_id');
  const dir = join(root, 'quic', run_id);
  if (!lstatSync(join(root, 'quic')).isDirectory() || !lstatSync(dir).isDirectory()) throw new Error('Invalid directory');
  function read(file) {
    const path = join(dir, file);
    if (!lstatSync(path).isFile()) throw new Error('Invalid source');
    return readFileSync(path, 'utf8');
  }
  const manifest = JSON.parse(read('index.json'));
  const log = read('events.jsonl'), env = read('environment.json');
  if (manifest.run_id !== run_id || manifest.gaps.includes('log_write')
      || sha256(log) !== manifest.events_sha256 || sha256(env) !== manifest.environment_sha256) {
    throw new Error('Evidence mismatch');
  }
  const environment = projectEnvironment(JSON.parse(env));
  if (environment.run_id !== run_id) throw new Error('Environment mismatch');
  const trace = traceIndex(run_id);
  const records = log.trimEnd().split('\n').map(line => {
    const row = projectRecord(JSON.parse(line));
    trace.add(row);
    return row;
  });
  const index = trace.finish();
  if (records.length !== manifest.lines || index.coverage !== manifest.coverage) throw new Error('Index mismatch');
  const target = join(dir, 'export.json');
  if (lstatSync(target, { throwIfNoEntry: false })) {
    if (read('export.json') !== json({ environment, index, records })) throw new Error('Export already exists');
  } else writeFileSync(target, json({ environment, index, records }), { flag: 'wx' });
  return target;
}
