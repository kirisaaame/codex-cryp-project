// Run A's room-only checks against a candidate checkout without editing it.
// No browser, transport or cryptographic implementation is involved.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const flag = process.argv[3];
const feature = new Map([
  ['--extended', 'boundaries'],
  ['--lifecycle', 'lifecycle'],
  ['--recovery', 'recovery'],
]).get(flag);
if (process.argv.length !== 3 && !(process.argv.length === 4 && feature)) {
  throw new Error('Usage: node tests/a-acceptance/chat-room.mjs <candidate> [--extended | --lifecycle | --recovery]');
}
const root = fileURLToPath(new URL('../../', import.meta.url));
const candidate = resolve(process.argv[2]);
const chat = join(candidate, 'crates/sgl-room/src/chat.rs');
if (!existsSync(chat)) throw new Error('The candidate must include the #25 room module');

const base = join(root, 'artifacts/a-chat-room');
mkdirSync(base, { recursive: true });
const cwd = mkdtempSync(join(base, 'run-'));
copyFileSync(join(candidate, 'Cargo.lock'), join(cwd, 'Cargo.lock'));
writeFileSync(join(cwd, 'Cargo.toml'), `[workspace]
[package]
name = "a-chat-room"
version = "0.1.0"
edition = "2024"
[lib]
path = "review.rs"
[features]
boundaries = []
lifecycle = ["boundaries"]
recovery = ["lifecycle"]
[dependencies]
sgl-domain = { path = ${JSON.stringify(join(candidate, 'crates/sgl-domain'))} }
serde_json = "1"
`);

// Use the actual room state machine. The harness supplies only fixtures and a mock writer.
const cases = fileURLToPath(new URL('./chat-room.rs', import.meta.url));
writeFileSync(join(cwd, 'review.rs'), `#[allow(dead_code)]
#[path = ${JSON.stringify(chat)}]
mod chat;
#[cfg(test)]
#[path = ${JSON.stringify(cases)}]
mod cases;
`);
const env = {
  ...process.env,
  A_CHAT_FIXTURES: join(root, 'tests/fixtures'),
  CARGO_TARGET_DIR: resolve(process.env.CARGO_TARGET_DIR || join(base, 'target')),
};
const result = spawnSync('cargo', ['test', '--offline', '--lib', ...(feature ? ['--features', feature] : []), '--', '--test-threads=1'], {
  cwd, env, windowsHide: true, stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
