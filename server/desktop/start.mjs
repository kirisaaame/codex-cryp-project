// Windows local Release demo. No LAN, WS fallback or global CA installation.
import { readFileSync, existsSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { launchRoom } from './room.mjs';
import { serveStatic } from '../static.mjs';
import { origin } from '../loopback-https.mjs';
import { prepareCertificates } from '../security/quic-certs.mjs';
import { attachLocalLesson } from '../lan/local-lesson.mjs';
import { openLog } from './log.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const help = {
  prerequisites: '请检查 Windows、Node.js 22+、Release 房间程序和聊天 Wasm 文件。',
  log: '启动记录不完整。请检查 local-data/desktop 的权限和剩余空间。',
  certificates: '证书不可用。检查系统时钟、OpenSSL 3 及 local-data/certs/quic，按指南重新生成。',
  https: '静态页面未能启动。检查本机 TCP 3000 是否被占用及 IPv6 回环是否可用。',
  room: '房间服务未就绪。检查本机 UDP 4433、Python 3 和 Release 程序。',
  browser: '安全页面未能加载。检查项目 Firefox、WebTransport 支持、证书信任和页面资源。',
  lost: '房间服务提前退出。请关闭本次窗口再重启。',
  cleanup: '未确认本次服务正常退出。请保留启动记录，确认端口释放后再启动。',
};

// Playwright's default SIGINT handler exits the process before our cleanup runs.
// Keep the trust policy in a temporary profile and let only desktop() own signals.
async function withDesktopFirefox(ca, headless, run) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(root, '.browser-cache');
  const { firefox } = await import('playwright');
  const profile = await mkdtemp(join(tmpdir(), 'sgl-desktop-'));
  try {
    const policy = join(profile, 'policies.json');
    await writeFile(policy, JSON.stringify({
      policies: { Certificates: { Install: [ca] } },
    }), { flag: 'wx' });
    const env = { ...process.env, PLAYWRIGHT_FIREFOX_POLICIES_JSON: policy };
    delete env.SSLKEYLOGFILE;
    const browser = await firefox.launch({
      env, headless, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      firefoxUserPrefs: { 'network.http.http3.disable_when_third_party_roots_found': false },
    });
    try { await run(browser); }
    finally { await browser.close(); }
  } finally { await rm(profile, { recursive: true, force: true, maxRetries: 5 }); }
}

export async function desktop({ pair = false, headless = false, onReady, report = console.log } = {}) {
  let stage = 'prerequisites', log, stop, room, failed, gap = false;
  const end = Promise.withResolvers();
  const cancel = () => end.resolve('cancel');
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, cancel);
  function record(event) {
    try { log?.record(event); } catch { gap = true; }
  }
  try {
    if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 22 ||
        !['target/release/sgl-room.exe', 'target/b19/pkg/chat_noise.js', 'target/b19/pkg/chat_noise_bg.wasm']
          .every(file => existsSync(join(root, file)))) throw new Error();
    stage = 'log';
    log = openLog(join(root, 'local-data/desktop'));
    report('本次记录  local-data/desktop/' + log.run_id);
    stage = 'certificates';
    const dir = prepareCertificates(join(root, 'local-data/certs'), false);
    if (existsSync(join(dir, 'ca-key.pem'))) throw new Error();
    const certificate = file => new X509Certificate(readFileSync(join(dir, file)));
    report('本机 CA SHA-256  ' + certificate('ca.pem').fingerprint256);
    report('localhost 证书检查通过，有效期至 ' + certificate('server.pem').validTo);
    record(stage);
    stage = 'https';
    stop = await serveStatic();
    record(stage);
    stage = 'room';
    room = launchRoom();
    await room.wait();
    record(stage);
    room.closed.then(() => end.resolve('lost'));
    stage = 'browser';
    report('页面 ' + origin + '   QUIC https://localhost:4433/game   战术通讯 /game-chat');
    report('关闭所有演示窗口或在这里按 Ctrl+C 退出。');
    await withDesktopFirefox(join(dir, 'ca.pem'), headless, async browser => {
      record('browser');
      const pages = [];
      browser.once('disconnected', () => end.resolve('closed'));
      for (let n = 0; n < (pair ? 2 : 1); n++) {
        const page = await browser.newPage({ viewport: headless ? { width: 1440, height: 1000 } : null });
        pages.push(page);
        page.once('close', () => {
          if (pages.every(current => current.isClosed())) end.resolve('closed');
        });
        await page.route('**/*', route => new URL(route.request().url()).origin === origin
          ? route.continue() : route.abort());
        const response = await page.goto(origin, { timeout: 15000 });
        if (!response.ok() || !await page.evaluate(() => typeof WebTransport === 'function')) throw new Error();
        await attachLocalLesson(page);
        await page.locator('#quick-start').waitFor({ state: 'attached', timeout: 10000 });
      }
      record('ready');
      if (gap) throw new Error();
      await onReady?.(pages);
      if (await end.promise === 'lost') {
        stage = 'lost';
        throw new Error();
      }
    });
  } catch (error) {
    failed = new Error(help[stage], { cause: error });
    record('failure');
  } finally {
    record('closing');
    const closed = await Promise.allSettled([room?.close(), stop?.()]);
    const clean = closed.every(result => result.status === 'fulfilled' && result.value !== false);
    record(clean ? 'stopped' : 'cleanup_failed');
    if (!clean) failed = new Error(help.cleanup, { cause: failed });
    for (const signal of signals) process.removeListener(signal, cancel);
  }
  if (gap) throw new Error(help.log, { cause: failed });
  if (failed) throw failed;
  return log.run_id;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.chdir(root);
  try {
    await desktop({ pair: process.argv.includes('--pair') });
    console.log('本次服务已退出。');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
