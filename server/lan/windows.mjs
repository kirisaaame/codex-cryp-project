import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { privateIP } from './access.mjs';

const run = promisify(execFile);
const guard = fileURLToPath(new URL('./firewall.ps1', import.meta.url));

export async function allowRoom(address, port, execute = run) {
  if (!privateIP(address) || port !== 3443) throw new Error('FIREWALL');
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const { stdout } = await execute(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
      guard, '-ServerId', String(process.pid), '-Address', address], { windowsHide: true, timeout: 180000 });
    if (stdout.trim() === 'READY') return;
  } catch (err) {
    if (err.code === 10) throw new Error('NETWORK_PROFILE');
    if (err.code === 11) throw new Error('DECLINED');
  }
  throw new Error('FIREWALL');
}

async function start() {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
  const { firefox } = await import('playwright');
  if (!existsSync(firefox.executablePath())) {
    console.log('首次使用，正在安装项目专用 Firefox…');
    execFileSync(process.execPath, ['server/lan/browser.mjs', '--install'], { stdio: 'inherit' });
  }
  const { launchRoom } = await import('./room.mjs');
  await launchRoom({ firewall: allowRoom });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  start().catch(() => {
    console.error('联机入口启动失败。请检查 Node.js 22+、npm ci、npm run lan:setup 及网络连接。');
    process.exitCode = 1;
  });
}
