// Run against the current or a separate integration checkout without editing its Cargo workspace.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginRun, revision } from '../s5/evidence.mjs';
import { beginRealRun, realCases } from '../s5/real-evidence.mjs';
import { saveEvidence } from '../s6/evidence.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const integration = resolve(process.argv[2] ?? root);
const certs = join(root, 'local-data/certs/quic');
// main and A use the same package names and versions with different wire types.
// Never let their path dependencies share build fingerprints.
const checkout = createHash('sha256').update(integration).digest('hex').slice(0, 12);
const target = join(resolve(process.env.CARGO_TARGET_DIR || join(root, 'target')), 'b15-' + checkout);
const args = process.argv.slice(2);
const shutdown = args[1] === '--s5-shutdown';
const real = args[1] === '--s5-real';
const capture = args[1] === '--s6-evidence';
const room = real || shutdown || capture;
const scratch = join(root, 'artifacts/b14', room ? checkout + '-real' : checkout);
if (args.some(arg => ['--s5-shutdown','--s5-real','--s6-evidence'].includes(arg)) && (!room || !existsSync(join(integration, 'crates/sgl-room/Cargo.toml')))) {
  console.error('S5_HANDLER_UNAVAILABLE: use a checkout containing sgl-room. No tools fallback.');
  process.exit(2);
}
const s5 = args[1] === '--s5';
const single = real && args.length === 4 && args[2] === '--case' && realCases.includes(args[3]);
if (args[0]?.startsWith('-') || (args.length > 1 && !(args.length === 2 && (room || s5)) && !single)) {
  throw new Error('Usage: node tests/b14/run.mjs <integration> [--s5 | --s5-shutdown | --s5-real [--case S5-01..S5-04] | --s6-evidence]');
}
for (const path of ['crates/sgl-domain/Cargo.toml', 'crates/sgl-protocol/src/replies.rs',
  'crates/sgl-transport/Cargo.toml', 'tests/fixtures/F-NORMAL.json']) {
  if (!existsSync(join(integration, path))) throw new Error('Use an integrated checkout containing ' + path);
}
if (!existsSync(join(certs, 'ca.pem'))) throw new Error('Run npm run quic:certs first');
const selected = single ? [args[3]] : realCases;
const evidence = real ? beginRealRun(root, integration, selected) : s5 ? beginRun(root, integration) : null;
if (s5) console.log('B-15 tools evidence: artifacts/b15/' + evidence.run);
if (real) console.log('B-15 real evidence: ' + evidence.dir);

function cargo(cwd, ...args) {
  const capture = args.includes('--message-format=json-render-diagnostics');
  const run = spawnSync('cargo', args, { cwd, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, CARGO_TARGET_DIR: target,
      B14_FIXTURES: join(integration, 'tests/fixtures'), B14_CERTS: certs,
      S5_PROTOCOL: join(integration, 'protocol'), S5_OUTPUT: evidence?.dir ?? '',
      S5_RUN: evidence?.run ?? '' } });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error('cargo ' + args[0] + ' failed');
  return run.stdout;
}

// Only the test executable depends on both the transport and the domain.
// Start from the integration lockfile; the extra local package needs its own lock entry.
function exercise() {
  mkdirSync(scratch, { recursive: true });
  const path = (...parts) => JSON.stringify(join(...parts));
  writeFileSync(join(scratch, 'Cargo.toml'), `[workspace]
[package]
name = "b14-handoff"
version = "0.1.0"
edition = "2024"
publish = false
[lib]
name = "s5_client"
path = ${path(root, 'tests/s5/client.rs')}
[[test]]
name = "handoff"
path = ${path(root, 'tests/b14/handoff.rs')}
[[test]]
name = "tools"
path = ${path(root, 'tests/s5/tools.rs')}
${room ? `[[test]]
name = "real"
path = ${path(root, 'tests/s5/real.rs')}` : ''}
[dependencies]
anyhow = "1"
serde_json = "1"
tokio = { version = "1", features = ["macros", "rt", "sync", "time"] }
rustls = { version = "0.23", default-features = false, features = ["std", "ring"] }
wtransport = { version = "0.7", default-features = false, features = ["ring", "quinn"] }
sgl-protocol = { path = ${path(integration, 'crates/sgl-protocol')} }
sgl-transport = { path = ${path(integration, 'crates/sgl-transport')} }
[dev-dependencies]
sgl-domain = { path = ${path(integration, 'crates/sgl-domain')} }
${room ? `sgl-room = { path = ${path(integration, 'crates/sgl-room')} }` : ''}
`);
  const lock = join(integration, 'Cargo.lock');
  cargo(integration, 'check', '--locked', '-p', 'sgl-transport', '-p', 'sgl-domain',
    ...(room ? ['-p', 'sgl-room'] : []));
  copyFileSync(lock, join(scratch, 'Cargo.lock'));
  cargo(scratch, 'check', '--offline', '--tests');
  const source = readFileSync(lock, 'utf8');
  for (const [, hash] of readFileSync(join(scratch, 'Cargo.lock'), 'utf8').matchAll(/^checksum = "(.+)"$/gm)) {
    if (!source.includes(hash)) throw new Error('Unexpected dependency outside integration lock');
  }
  cargo(scratch, 'clippy', '--frozen', '--tests', '--', '-D', 'warnings');
  if (room) {
    const output = cargo(scratch, 'test', '--frozen', '--test', 'real', '--no-run',
      '--message-format=json-render-diagnostics');
    const binary = output.trim().split(/\r?\n/).map(line => JSON.parse(line))
      .find(item => item.target?.name === 'real' && item.executable)?.executable;
    if (!binary) throw new Error('Missing RoomService test executable');
    function execute(name, run) {
      const env = { ...process.env };
      delete env.SSLKEYLOGFILE;
      if (run) env.B16_RUN = run;
      const result = spawnSync(binary, ['--exact', name, '--nocapture'],
        { cwd: scratch, env, encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
      if (result.error) throw result.error;
      return result;
    }
    if (capture) {
      const run = 'B16-' + randomBytes(10).toString('hex');
      saveEvidence(root, integration, run, execute('s6_evidence', run));
      return;
    }
    if (shutdown) {
      const result = execute('shutdown_restart');
      const rows = result.stdout.split(/\r?\n/).filter(line => line.startsWith('b15_shutdown '));
      const passed = result.status === 0 && result.stdout.includes('test result: ok. 1 passed') &&
        rows.length === 2 && rows.every((row, i) =>
          row === 'b15_shutdown generation=' + i + ' callbacks=' + (2 - i) +
            ' rooms=0 bindings=0 ai_tasks=0 cache_entries=0');
      const dir = join(root, 'artifacts/b15-shutdown');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'restart-' + Date.now() + '.json');
      writeFileSync(file, JSON.stringify({ client: revision(root), integration: revision(integration),
        result: passed ? 'passed' : 'failed', formal: 'pending', generations: passed ? rows : [] },
        null, 2) + '\n', { flag: 'wx' });
      console.log('S5-12 shutdown and restart evidence:', file);
      if (!passed) throw new Error('Shutdown/restart failed, verified generations: ' + rows.length);
      console.log('Two personal notifications, FIN, restart, old room rejection and cleanup verified');
      return;
    }
    for (const id of selected) evidence.record(id, execute(id.toLowerCase().replace('-', '_')));
    return;
  }
  cargo(scratch, 'test', '--frozen', '--test', 'handoff');
  if (s5) {
    cargo(scratch, 'test', '--frozen', '--lib', '--test', 'tools');
  }
}

try {
  exercise();
} catch (error) {
  evidence?.finish(false);
  throw error;
}
if (evidence) {
  if (!evidence.finish(true)) throw new Error('Incomplete B-15 evidence');
  console.log(real ? 'RoomService local verification complete. See A-11 for formal results.' :
    'B-15 scripted tools only. See A-11 for real room results.');
}
