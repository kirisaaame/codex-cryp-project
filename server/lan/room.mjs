import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { attachLocalLesson } from './local-lesson.mjs';
import { addresses } from './access.mjs';
import { withPlayer } from './browser.mjs';
import { createRoomJoiner, hostRoom } from './seat.mjs';

const messages = {
  CHAT_MODE: '请双方使用相同版本的战术聊天入口。此次连接已停止。',
  LAN_CHILD_UNAVAILABLE: '未能启动或连接专用房间，请检查 Rust 构建和 UDP 3444。',
  CLEANUP_FAILED: '关房未能确认资源回收，请核对本轮进程和临时规则。',
  NETWORK_PROFILE: '所选网卡不是可用的专用网络。请核对网卡，或取消临时放行后再试。',
  DECLINED: '未获得 Windows 授权，本次建房已取消。可以取消勾选，使用已有网络规则。',
  FIREWALL: '未能确认监听端口或本轮临时规则，本次建房已取消。请检查 Windows 防火墙和脚本执行策略。',
  NO_OPENSSL: '创建房间需要 OpenSSL，请安装后重启，或设置 OPENSSL_PATH。',
  INVALID_CODE: '请粘贴完整的 30 位房间码，注意区分大小写。',
  NOT_LOCAL: '未找到同一子网的网卡，请检查两台电脑的网络。',
  AMBIGUOUS_NETWORK: '有多张网卡匹配房主所在子网，请核对网络后再加入。',
  UNREACHABLE: '未找到房主。请核对房间码、房主网卡和局域网 UDP 连接。',
  NETWORK: '已找到房主，但无法连接游戏服务。请检查局域网 TCP 连接。',
  IDENTITY: '未能建立可信连接，请核对最新房间码、设备时间和 TCP 连接。',
  NEED_PASSWORD: '该房间设有密码，请输入后加入。',
  PASSWORD_FORMAT: '密码不能全为空白或包含控制字符，最多 128 字节。',
  WRONG_PASSWORD: '密码不正确，请重试。',
  RATE_LIMIT: '密码尝试过多，请在 30 秒后再试。',
  CLOSED: '房间已关闭，请向房主索取新房间码。',
  STARTED: '战斗已开始，不能加入。',
  RESERVED: '有人正在加入。若连接中断，请等待 45 秒后重试。',
  FULL: '房间已满，无法加入。',
  EADDRINUSE: '房主端口已被占用，请关闭上一局或换用其他端口。',
  NO_ADAPTER: '请选择与队友同一子网的网卡。',
};

export async function enterGame(page, { room, code, locked, chat = false }) {
  const hosting = !room;
  if (hosting) await attachLocalLesson(page);
  page.setDefaultTimeout(10000);
  await page.evaluate(config => {
    Object.defineProperty(window, 'sglRoom', { value: Object.freeze(config) });
    const dialog = document.querySelector('#lan-dialog');
    dialog.querySelector('label').firstChild.textContent = '房间码';
    if (config.chat) {
      document.querySelector('#transport-tag').textContent = '局域网 QUIC · TLS 1.3';
      document.querySelector('#room-dialog-copy').textContent = '局域网双人房，战术聊天需另行核验。';
    }
    dialog.querySelector('p').textContent = (config.chat
      ? '队友打开战术聊天联机入口，选择「加入房间」并粘贴下方房间码。'
      : '队友运行 npm run lan:room，选择「加入房间」并粘贴下方房间码。') +
      (config.locked ? '请另外告知房间密码。' : '免密房间，请仅私发给队友。');
  }, { code, locked, chat });
  await page.click('#room-button');
  await page.fill('#player-name', hosting ? '房主' : '队友');
  if (!hosting) {
    await page.getByText('加入房间', { exact: true }).click();
    await page.fill('#room-id-input', room);
  }
  if (chat) {
    if (!await page.locator('#chat-entry-input').isVisible()) throw new Error('CHAT_MODE');
    await page.check('#chat-entry-input');
  }
  await page.click('#room-form button[type=submit]');
  await page.locator('#ready-player').waitFor();
}

// Only a user click can ask to leave the game. The remote page never gets
// a launcher binding, form parameters, or authority to start a new server.
export async function waitForLobbyReturn(page) {
  const closed = page.waitForEvent('close', { timeout: 0 }).then(() => false);
  const back = page.evaluate(() => new Promise(resolve => {
    const dialog = document.querySelector('#scene-dialog');
    const warning = dialog?.querySelector('.dialog-warning');
    const start = dialog?.querySelector('#start-scene');
    if (warning && start) {
      warning.textContent = '当前窗口已绑定联机房间。请在本机练习窗口启动实验，联机对局会保留。';
      start.remove();
      dialog.querySelector('.dialog-actions [data-close]').textContent = '返回联机对局';
    }
    const overlay = document.querySelector('#result-overlay');
    if (!overlay) return;
    function render() {
      const button = overlay.querySelector('#new-demo');
      if (!button) return;
      button.id = 'return-to-lobby';
      button.textContent = '返回联机大厅';
      const hint = overlay.querySelector('p');
      if (hint) hint.textContent = '返回后关闭本次连接，可重新创建房间或输入新房间码加入。';
      button.addEventListener('click', event => {
        if (!event.isTrusted || overlay.hidden) return;
        button.disabled = true;
        observer.disconnect();
        resolve(true);
      });
    }
    const observer = new MutationObserver(render);
    observer.observe(overlay, { childList: true });
    render();
  })).catch(error => {
    if (page.isClosed()) return false;
    if (error.message.includes('Execution context was destroyed')) return closed;
    throw error;
  });
  return Promise.race([closed, back]);
}

// Reopen only after the previous profile, listener, child and rules are gone.
export async function launchRoom(options = {}) {
  let reopen;
  do {
    reopen = await launchRound(options);
  } while (reopen);
}

// This offline page and the game have separate browser profiles. The privileged
// binding never enters the remote game page, and accepts requests only once.
async function launchRound({ headless = false, port = 3443, onForm, onGame, firewall, prepareChat, preferTemporary = false } = {}) {
  const chat = typeof prepareChat === 'function';
  if (chat && (port !== 3443 || firewall)) throw new Error('CHAT_MODE');
  const { firefox } = await import('playwright');
  const shell = await firefox.launch({ headless });
  let running, roomHost, busy = false, game, reopen = false;
  try {
    const form = await shell.newPage({ viewport: headless ? { width: 1040, height: 800 } : null });
    await form.route('**/*', route => route.abort());
    const choices = addresses();
    const joinRoom = createRoomJoiner(chat ? 'lan-chat' : undefined);
    const started = Promise.withResolvers();
    form.once('close', () => started.resolve(false));
    await form.exposeBinding('openRoom', async ({ frame }, data) => {
      if (frame !== form.mainFrame() || frame.url() !== 'about:blank' || busy) return { message: busy === 'cleanup' ? messages.CLEANUP_FAILED : '正在连接' };
      busy = true;
      try {
        const { hosting, address, code, password } = data;
        if (hosting && !choices.some(c => c.address === address)) throw new Error('NO_ADAPTER');
        if (hosting) {
          try {
            if (chat) {
              const { hostChatRoom } = await import('./chat-entry.mjs');
              roomHost = await hostChatRoom(address, password, info =>
                prepareChat(info, data.temporary === true));
            } else roomHost = await hostRoom(address, password, port);
          } catch (e) { if (e.code === 'ENOENT') throw new Error('NO_OPENSSL'); throw e; }
          if (firewall && data.temporary === true) await firewall(address, port);
          if (form.isClosed()) throw new Error('CLOSED');
        }
        const access = hosting ? { invite: roomHost.host, code: roomHost.code } : await joinRoom(code, password);
        if (chat !== (access.invite.mode === 'lan-chat')) throw new Error('CHAT_MODE');
        const ready = Promise.withResolvers();
        const locked = password !== '';
        data.password = '';
        running = withPlayer(access.invite, async page => {
          game = page;
          await enterGame(page, { room: access.room, code: hosting ? roomHost.code : code, locked, chat });
          if (hosting) {
            if (chat) await roomHost.publishedCode();
            else roomHost.publish();
            await page.click('#invite-peer');
            await page.locator('#lan-dialog').waitFor();
          }
          const closing = waitForLobbyReturn(page);
          ready.resolve();
          reopen = await closing;
        }, { headless });
        running.catch(err => ready.reject(err));
        await ready.promise;
        started.resolve(true);
        return { ok: true };
      } catch (e) {
        try { await roomHost?.close(); }
        catch { e = new Error('CLEANUP_FAILED'); }
        roomHost = running = game = null;
        busy = e.message === 'CLEANUP_FAILED' ? 'cleanup' : false;
        return { message: messages[e.code] || messages[e.message] || '未能进入大厅，请检查 Firefox、OpenSSL 及本机网络。',
          password: ['NEED_PASSWORD', 'WRONG_PASSWORD', 'RATE_LIMIT'].includes(e.message),
          prompt: e.message === 'NEED_PASSWORD' };
      }
    });
    await form.setContent(await readFile(new URL('./room.html', import.meta.url), 'utf8'));
    await form.evaluate(({ entries, allow, chat, preferTemporary }) => {
      document.querySelector('#permission').hidden = !allow;
      document.querySelector('#temporary').checked = allow && (!chat || preferTemporary);
      if (chat) {
        document.querySelector('h1').textContent = '局域网联机 · 战术聊天';
        document.querySelector('footer').textContent = '仅限同一子网 · QUIC / TLS 1.3 · 入房后另行核验聊天';
        document.querySelector('#permission small').textContent =
          (preferTemporary ? '已按本机偏好勾选，可取消。' : '默认不加规则。') +
          '勾选并确认 Windows 提示后，仅对所选专用网卡同一子网临时放行 Node TCP、UDP 3443 和本轮 Rust UDP 3444，关房撤销。';
      }
      const select = document.querySelector('#address');
      if (entries.length !== 1) select.add(new Option('请选择与队友同一子网的网卡', ''));
      for (const { name, address } of entries) select.add(new Option(name + ' · ' + address, address));
    }, { entries: choices, allow: chat || Boolean(firewall), chat, preferTemporary: preferTemporary === true });
    await onForm?.(form);
    if (!await started.promise) return;
    await shell.close();
    await onGame?.(game);
    await running;
    return reopen;
  } finally {
    await game?.close().catch(() => {});
    try { await roomHost?.close(); }
    finally { await shell.close(); }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
  const port = Number(process.argv[2] ?? 3443);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || process.argv.length > 3) {
    console.error('用法 npm run lan:room -- [房主端口 1024–65535]'); process.exitCode = 1;
  } else {
    launchRoom({ port }).catch(() => {
      console.error('未能打开联机窗口，请先运行 npm ci 和 npm run lan:setup。'); process.exitCode = 1;
    });
  }
}
