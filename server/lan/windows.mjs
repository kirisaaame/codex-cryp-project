import { execFile, execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { privateIP } from './access.mjs';

const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const run = promisify(execFile);
const guard = fileURLToPath(new URL('./firewall.ps1', import.meta.url));

export async function allowRoom(address, port, execute = run) {
  if (!privateIP(address) || port !== 3443) throw new Error('FIREWALL');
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

// This helper is reachable only from the trusted, offline host form.
// Inspecting the listeners never requests elevation. Adding the Rust rule
// requires a second, explicit opt-in specific to this three-socket mode.
export async function prepareChatRoom(info, temporary = false, startGuard = spawn) {
  const { address, pagePort, quicPort, nodePid, rustPid, onLost } = info;
  if (!privateIP(address) || pagePort !== 3443 || quicPort !== 3444 || nodePid !== process.pid ||
      !Number.isInteger(rustPid) || rustPid <= 0 || rustPid > 2147483647 || rustPid === nodePid ||
      typeof onLost !== 'function' || typeof temporary !== 'boolean') throw new Error('FIREWALL');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', guard,
    '-ServerId', String(nodePid), '-Address', address, '-RustId', String(rustPid)];
  if (!temporary) args.push('-InspectOnly');
  const helper = startGuard(shell, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const ready = Promise.withResolvers(), ended = Promise.withResolvers();
  let started = false, cleared = false, closing = false;
  const timeout = setTimeout(() => {
    ready.reject(new Error('FIREWALL'));
    helper.kill();
  }, 180000);
  function finish(code) {
    clearTimeout(timeout);
    if (!started) ready.reject(new Error(code === 10 ? 'NETWORK_PROFILE' : code === 11 ? 'DECLINED' : 'FIREWALL'));
    if (temporary && started && !closing) onLost();
    ended.resolve(code === 0 && started && (!temporary || cleared));
  }
  helper.once('error', () => ready.reject(new Error('FIREWALL')));
  helper.once('close', finish);
  createInterface({ input: helper.stdout }).on('line', line => {
    if (line === 'READY' && !started) {
      started = true;
      clearTimeout(timeout);
      ready.resolve();
    } else if (line === 'CLEARED' && started) cleared = true;
  });
  await ready.promise;
  if (!temporary && !await ended.promise) throw new Error('FIREWALL');
  return async () => {
    closing = true;
    let timer;
    try {
      const result = await Promise.race([ended.promise,
        new Promise(resolve => { timer = setTimeout(() => resolve(false), 15000); })]);
      if (!result) throw new Error('CLEANUP_FAILED');
    } finally { clearTimeout(timer); }
  };
}

// A per-user preference only preselects a visible checkbox. No listener,
// elevation or firewall work occurs until the host submits the local form.
export async function chatRulePreference(action = 'read', local = process.env.LOCALAPPDATA) {
  if (!['read', '--remember-temporary', '--forget-temporary'].includes(action)) throw new Error('CHAT_MODE');
  if (!local) {
    if (action === 'read') return false;
    throw new Error('PREFERENCE');
  }
  const dir = join(local, 'SecureGameLink');
  const file = join(dir, 'chat-host-temporary-v1');
  if (action === '--remember-temporary') {
    await mkdir(dir, { recursive: true });
    await writeFile(file, 'enabled\n', { mode: 0o600 });
    return true;
  }
  if (action === '--forget-temporary') {
    await rm(file, { force: true });
    return false;
  }
  return await readFile(file, 'utf8').catch(() => '') === 'enabled\n';
}

async function start() {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === '--chat' && ['--remember-temporary', '--forget-temporary'].includes(args[1])) {
    const enabled = await chatRulePreference(args[1]);
    console.log(enabled ? '已记住本机建房选择。创建时仍需确认 Windows 提示，关房自动撤销。' : '已取消默认勾选。');
    return;
  }
  if (args.length && (args.length !== 1 || args[0] !== '--chat')) throw new Error('CHAT_MODE');
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
  const { firefox } = await import('playwright');
  if (!existsSync(firefox.executablePath())) {
    console.log('首次使用，正在安装项目专用 Firefox…');
    execFileSync(process.execPath, ['server/lan/browser.mjs', '--install'], { stdio: 'inherit' });
  }
  const { launchRoom } = await import('./room.mjs');
  await launchRoom(args.length ? { prepareChat: prepareChatRoom, preferTemporary: await chatRulePreference() } : { firewall: allowRoom });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  start().catch(error => {
    if (error.message === 'CLEANUP_FAILED') {
      console.error('关房后未确认本轮进程或规则已回收，请核对后再启动。');
      process.exitCode = 1;
      return;
    }
    console.error('联机入口启动失败。请检查 Node.js 22+、npm ci、npm run lan:setup 及网络连接。');
    process.exitCode = 1;
  });
}
