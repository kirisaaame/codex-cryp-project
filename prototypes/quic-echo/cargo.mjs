import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

// An IDE opened before rustup was installed can still have the old PATH.
// Keep the shell's selected toolchain first and include rustc for Cargo's children.
const cargoHome = process.env.CARGO_HOME || join(homedir(), '.cargo');
const bin = join(cargoHome, 'bin');
process.env.PATH = [process.env.PATH, bin].filter(Boolean).join(delimiter);

const [command, ...args] = process.argv.slice(2);
const scope = command === 'test' ? ['--workspace'] : ['-p', 'quic-echo'];
const result = spawnSync('cargo', [command, '--locked', ...scope, ...args],
  { stdio: 'inherit' });
if (result.error) {
  console.error(result.error.code === 'ENOENT'
    ? `找不到 Cargo。请检查 Rust 安装以及 PATH 或 ${bin}。若刚安装 Rust，请完全退出并重开 IDE。`
    : result.error.message);
}
process.exitCode = result.status ?? 1;
