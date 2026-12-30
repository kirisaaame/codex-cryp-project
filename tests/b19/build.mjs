import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';

const args = ['--locked', '--manifest-path', 'prototypes/chat-noise/Cargo.toml'];
const output = ['--target-dir', 'target/b19'];
const run = (bin, args, env = process.env) => execFileSync(bin, args, { stdio: 'inherit', env });
const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', ...args], { maxBuffer: 8e6 }));
const snow = metadata.packages.find(p => p.name === 'snow');
const vector = join(dirname(snow.manifest_path), 'tests/vectors/cacophony.txt');
run('cargo', ['test', ...args, ...output], { ...process.env, SNOW_VECTOR: vector });
run('cargo', ['build', ...args, ...output, '--release', '--target', 'wasm32-unknown-unknown']);
const local = 'target/b19-tools/bin/wasm-bindgen' + (process.platform === 'win32' ? '.exe' : '');
run(existsSync(local) ? local : 'wasm-bindgen', ['--target', 'web', '--no-typescript', '--out-dir',
  'target/b19/pkg', 'target/b19/wasm32-unknown-unknown/release/chat_noise.wasm']);
