import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cookieName, privateIP } from './access.mjs';

export function parseIssuer(ca) {
  const issuer = new X509Certificate(ca);
  const now = Date.now();
  if (!issuer.ca || !issuer.verify(issuer.publicKey) ||
      Date.parse(issuer.validFrom) > now || Date.parse(issuer.validTo) <= now) {
    throw new Error('邀请证书无效或过期，请向房主索取新文件。');
  }
  return issuer.toString();
}

export function parseInvite(data) {
  const { version, url, ca, token } = data ?? {};
  if (version !== 1 || typeof url !== 'string' || typeof ca !== 'string' ||
      typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('邀请文件格式错误。');
  const endpoint = new URL(url);
  if (endpoint.origin !== url || endpoint.protocol !== 'https:' || !privateIP(endpoint.hostname)) {
    throw new Error('邀请必须指向局域网 HTTPS 地址。');
  }
  return { url, token, ca: parseIssuer(ca) };
}

// Install this run's single CA in a disposable browser profile. Never change OS trust.
async function withBrowser(url, ca, run, { headless = true, lanChat = false } = {}) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
  const { firefox } = await import('playwright');
  const dir = await mkdtemp(join(tmpdir(), 'sgl-player-'));
  let browser;
  try {
    const trust = join(dir, 'lan-ca.pem'), policy = join(dir, 'policies.json');
    await writeFile(trust, ca);
    await writeFile(policy, JSON.stringify({ policies: { Certificates: { Install: [trust] } } }));
    const env = { ...process.env, PLAYWRIGHT_FIREFOX_POLICIES_JSON: policy };
    delete env.SSLKEYLOGFILE;
    browser = await firefox.launch({ headless, env,
      firefoxUserPrefs: lanChat ? { 'network.http.http3.disable_when_third_party_roots_found': false } : {},
    });
    const context = await browser.newContext({ viewport: headless ? { width: 1440, height: 900 } : null });
    await context.route('**/*', route => new URL(route.request().url()).origin === url
      ? route.continue() : route.abort());
    return await run(context);
  } finally {
    await browser?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function withPlayer(invitation, play, options) {
  const { url, token, ca } = parseInvite(invitation);
  return withBrowser(url, ca, async context => {
    const page = await context.newPage();
    await context.addCookies([{ name: cookieName, value: token, url: url + '/', secure: true,
      httpOnly: true, sameSite: 'Strict' }]);
    const response = await page.goto(url, { timeout: 15000 });
    if (!response?.ok()) throw new Error('邀请失效或不在同一网段，请向房主核实。');
    await play(page);
  }, { ...options, lanChat: invitation.mode === 'lan-chat' });
}

// Use the same TLS verifier as the game. A local, script-free document gives
// fetch a same-origin context. Only the HTTPS POST ever goes to the LAN.
export async function requestSeat(url, ca, code, password, mode) {
  return withBrowser(url, ca, async context => {
    const page = await context.newPage();
    const local = url + '/.sgl-local-bootstrap';
    await page.route(local, route => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><title>LAN</title>',
    }), { times: 1 });
    await page.goto(local, { timeout: 5000 });
    // Firefox fetch reports both TLS and TCP failures as TypeError. Only
    // classify explicit network errors, never infer success or retry.
    let networkFailure = false;
    page.on('requestfailed', request => {
      if (request.url() === url + '/api/lan/seat' &&
          /^NS_ERROR_(CONNECTION_REFUSED|NET_TIMEOUT|OFFLINE|NET_UNREACHABLE)$/.test(request.failure()?.errorText)) {
        networkFailure = true;
      }
    });
    return page.evaluate(async credentials => {
      const response = await fetch('/api/lan/seat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        body: JSON.stringify(credentials), signal: AbortSignal.timeout(5500),
      });
      if (response.headers.get('content-type') !== 'application/json') throw new Error();
      return response.json();
    }, { code, password, mode }).catch(error => {
      if (networkFailure) return { error: 'NETWORK' };
      throw error;
    });
  });
}

async function main() {
  if (process.argv[2] === '--install') {
    process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
    execFileSync(process.execPath, ['node_modules/playwright/cli.js', 'install', 'firefox'], { stdio: 'inherit' });
    return;
  }
  const path = process.argv[2] ?? 'local-data/lan/sgl-lan.json';
  if (process.argv.length > 3) throw new Error('请将邀请文件路径放在一对双引号内。');
  const data = JSON.parse(await readFile(path, 'utf8'));
  await withPlayer(data, async page => {
    console.log('已打开局域网专用窗口。关闭浏览器后结束本次连接。');
    await page.waitForEvent('close', { timeout: 0 });
  }, { headless: false });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(err => {
    console.error(err.code === 'ENOENT' ? '找不到邀请文件，请先开服或提供邀请文件路径。'
      : err instanceof SyntaxError ? '邀请文件不是有效的 JSON。'
      : err.message.includes('Executable doesn') ? '请先运行 npm run lan:setup。'
      : err.message.split('\n')[0]);
    console.error('请核对最新邀请、同一网段、房主服务和防火墙。');
    process.exitCode = 1;
  });
}
