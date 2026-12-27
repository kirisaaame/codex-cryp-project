// Run against A's integrated checkout without merging it into dev_B or editing its workspace.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginRun } from '../s5/evidence.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const integration = resolve(process.argv[2] ?? root);
const certs = join(root, 'local-data/certs/quic');
// main and A use the same package names and versions with different wire types.
// Never let their path dependencies share build fingerprints.
const checkout = createHash('sha256').update(integration).digest('hex').slice(0, 12);
const scratch = join(root, 'artifacts/b14', checkout);
const target = join(resolve(process.env.CARGO_TARGET_DIR || join(root, 'target')), 'b15-' + checkout);
const args = process.argv.slice(2);
if (args.includes('--s5-real')) {
  console.error('S5_HANDLER_UNAVAILABLE: production room Handler not connected. No tools fallback.');
  process.exit(2);
}
const s5 = args[1] === '--s5';
if (args.length > 2 || args[0]?.startsWith('-') || (args.length === 2 && !s5)) {
  throw new Error('Usage: node tests/b14/run.mjs <integration> [--s5 | --s5-real]');
}
for (const path of ['crates/sgl-domain/Cargo.toml', 'crates/sgl-protocol/src/replies.rs',
  'crates/sgl-transport/Cargo.toml', 'tests/fixtures/F-NORMAL.json']) {
  if (!existsSync(join(integration, path))) throw new Error('Use an integrated checkout containing ' + path);
}
if (!existsSync(join(certs, 'ca.pem'))) throw new Error('Run npm run quic:certs first');
const evidence = s5 ? beginRun(root, integration) : null;
if (evidence) console.log('B-15 tools evidence: artifacts/b15/' + evidence.run);

function cargo(cwd, ...args) {
  const run = spawnSync('cargo', args, { cwd, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, CARGO_TARGET_DIR: target,
      B14_FIXTURES: join(integration, 'tests/fixtures'), B14_CERTS: certs,
      S5_PROTOCOL: join(integration, 'protocol'), S5_OUTPUT: evidence?.dir ?? '',
      S5_RUN: evidence?.run ?? '' } });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error('cargo ' + args[0] + ' failed');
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
`);
  const lock = join(integration, 'Cargo.lock');
  cargo(integration, 'check', '--locked', '-p', 'sgl-transport', '-p', 'sgl-domain');
  copyFileSync(lock, join(scratch, 'Cargo.lock'));
  cargo(scratch, 'check', '--offline', '--tests');
  const source = readFileSync(lock, 'utf8');
  for (const [, hash] of readFileSync(join(scratch, 'Cargo.lock'), 'utf8').matchAll(/^checksum = "(.+)"$/gm)) {
    if (!source.includes(hash)) throw new Error('Unexpected dependency outside integration lock');
  }
  cargo(scratch, 'clippy', '--frozen', '--tests', '--', '-D', 'warnings');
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
  console.log('B-15 tools only. A-11 S5-01..16 pending: production room Handler not connected.');
}
