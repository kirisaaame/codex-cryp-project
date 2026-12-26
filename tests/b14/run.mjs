// Run against A's integrated checkout without merging it into dev_B or editing its workspace.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const integration = resolve(process.argv[2] ?? root);
const certs = join(root, 'local-data/certs/quic');
const scratch = join(root, 'artifacts/b14');
for (const path of ['crates/sgl-domain/Cargo.toml', 'crates/sgl-protocol/src/replies.rs',
  'crates/sgl-transport/Cargo.toml', 'tests/fixtures/F-NORMAL.json']) {
  if (!existsSync(join(integration, path))) throw new Error('Use an integrated checkout containing ' + path);
}
if (!existsSync(join(certs, 'ca.pem'))) throw new Error('Run npm run quic:certs first');

function cargo(cwd, ...args) {
  const run = spawnSync('cargo', args, { cwd, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || join(root, 'target'),
      B14_FIXTURES: join(integration, 'tests/fixtures'), B14_CERTS: certs } });
  if (run.error) throw run.error;
  if (run.status !== 0) process.exit(run.status ?? 1);
}

// Only the test executable depends on both the transport and the domain.
// Start from the integration lockfile; the extra local package needs its own lock entry.
mkdirSync(scratch, { recursive: true });
const path = (...parts) => JSON.stringify(join(...parts));
writeFileSync(join(scratch, 'Cargo.toml'), `[workspace]
[package]
name = "b14-handoff"
version = "0.1.0"
edition = "2024"
publish = false
[[test]]
name = "handoff"
path = ${path(root, 'tests/b14/handoff.rs')}
[dev-dependencies]
anyhow = "1"
serde_json = "1"
tokio = { version = "1", features = ["macros", "rt", "sync", "time"] }
rustls = { version = "0.23", default-features = false, features = ["std", "ring"] }
wtransport = { version = "0.7", default-features = false, features = ["ring", "quinn"] }
sgl-protocol = { path = ${path(integration, 'crates/sgl-protocol')} }
sgl-transport = { path = ${path(integration, 'crates/sgl-transport')} }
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
