// Run against a prepared D checkout. Never log Playwright errors, raw events or page data.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout, mode = 'normal', ...rest] = process.argv.slice(2);
// Counts include the two confirmation records once both users have verified.
const records = new Map(Object.entries({
  default: 0, silent: 0, cancel: 0, timeout: 0, mismatch: 0, normal: 6, extended: 10, burst: 7, rooms: 14, closed: 6,
  retry: 6, stop: 4, disconnect: 4, feedback: 0, records: 0, eligibility: 0, decline: 6, transition: 8,
}));
if (!checkout || !records.has(mode) || rest.length) {
  throw new Error('Usage: node chat-page.mjs <checkout> [' + [...records.keys()].join('|') + ']');
}
process.chdir(resolve(checkout));
const local = path => import(pathToFileURL(resolve(path)));
// Playwright resolves the browser cache when @playwright/test is first loaded.
process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.browser-cache');
const { expect } = createRequire(resolve('package.json'))('@playwright/test');
const { startRoom } = await local('tests/s6/room-process.mjs');
const { withFirefox } = await local('prototypes/quic-echo/firefox.mjs');
const { serveStatic } = await local('server/static.mjs');
const { playOne } = await local('tests/e2e/actions.mjs');

const result = { mode, errors: 0, failures: [] };
let stage = 'setup', room, stop;
const startup = [];
const check = (ok, name) => { if (!ok) result.failures.push(name); };
const sleep = ms => new Promise(done => setTimeout(done, ms));
const snapshot = page => page.evaluate(async () => (await import('/game/view.mjs')).state.snapshot);
const click = (page, id) => page.locator('#' + id).click();
const fingerprint = async page => (await page.locator('#chat-fingerprint').textContent())
  .replace(/[\s:]/g, '').toLowerCase();
const timeline = page => page.locator('#chat-trace-nodes button').evaluateAll(
  buttons => buttons.map(button => button.dataset.state));
const paused = async page => await page.locator('#pause-animation').getAttribute('aria-label') === '继续动画';

const incoming = page => page.locator('.chat-message').filter({
  has: page.locator('.chat-message-meta', { hasText: '队友' }),
});

async function send(sender, peer, text) {
  const messages = incoming(peer);
  const prior = await messages.count();
  await sender.fill('#chat-text', text);
  await click(sender, 'chat-send');
  await expect(messages).toHaveCount(prior + 1);
  await expect(messages.last().locator('p')).toHaveText(text);
}

async function readExport(host) {
  stage = 'export';
  const [file] = await Promise.all([host.waitForEvent('download'), click(host, 'export-events')]);
  try {
    const chunks = [];
    for await (const chunk of await file.createReadStream()) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await file.delete();
  }
}

// Restrict captures to the fixed nine-node display. Only public labels are
// allowed in the crop. The composer and identity panels stay hidden.
async function nodeEvidence(page, kind, peer = false) {
  const events = (await readExport(page)).chat_events;
  stage = 'node-evidence-' + kind;
  const nodes = page.locator('#chat-trace-nodes');
  const labels = await nodes.locator('button').evaluateAll(buttons => buttons.map(b =>
    [b.dataset.chatNode, b.dataset.state, b.querySelector('.node-title').textContent]));
  const ids = ['select', 'handshake', 'derive', 'verify', 'encrypt', 'relay', 'authenticate', 'deliver', 'block'];
  assert.deepEqual(labels.map(row => row[0]), ids);
  assert.deepEqual(labels.map(row => row[2]), ['信道选择', '临时密钥协商', '会话密钥派生', '队友身份核验',
    '消息加密', '密文转发', '完整性验证', '消息解密', '异常拦截']);
  const sources = ['client', 'client', 'client', 'client', 'sender', 'server', 'receiver', 'receiver'];
  if (kind === 'extended') {
    for (const [i, source] of sources.entries()) {
      assert.ok(events.some(event => event.node === ids[i] && event.source === source));
      assert.equal(labels[i][1], 'passed');
    }
    assert.equal(labels[8][1], 'idle');
    assert.ok(!events.some(e => e.node === 'block'));
  } else {
    assert.ok(events.some(e => e.node === 'block' && e.result === 'AUTH_FAILED' && e.source === 'client'));
    assert.ok(!events.some(e => ids.slice(4, 8).includes(e.node)));
    assert.ok(labels.slice(4, 8).every(row => row[1] === 'idle'));
    assert.equal(labels[8][1], 'rejected');
  }
  const status = await nodes.locator('.node-state').allTextContents();
  // Record the known teaching-label gaps separately from transport success.
  result.pendingHandshakeLabel = Boolean(result.pendingHandshakeLabel || (kind === 'extended' && status[1] === '协商中'));
  result.clearedPathLabel = kind === 'mismatch' && status.slice(0, 4).every(s => s === '未发生');
  if (process.env.SGL_CHAT_NODE_PROOF === '1') {
    const safe = new Set(['未发生', '未观测', '战术通讯', '协商中', '已派生', '已确认', '已写出',
      '已写完', '已交付', '已转发', '已发出', '通过', '认证失败', '已协商', '已结束', '记录已清除']);
    const owners = new Set(['客户端', '发送方', '中继', '接收方', '客户端 / 发送方 / 中继 / 接收方']);
    const sources = await nodes.locator('.node-source').allTextContents();
    assert.ok(status.length === 9 && sources.length === 9 && status.every(s => safe.has(s)) &&
      sources.every(s => owners.has(s)));
    const allowed = [...labels.map(row => row[2]), ...status, ...sources];
    const texts = await nodes.evaluate(root => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const words = [];
      while (walker.nextNode()) if (walker.currentNode.textContent.trim()) words.push(walker.currentNode.textContent.trim());
      return words;
    });
    assert.ok(texts.every(s => allowed.includes(s)));
    const png = await nodes.screenshot({ animations: 'disabled',
      style: 'body * {visibility:hidden!important} #chat-trace-nodes, #chat-trace-nodes * {visibility:visible!important}' });
    const dir = resolve('artifacts/a-chat');
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, kind + (peer ? '-peer' : '') + '.png'), png);
  }
  result.checkedNodes = labels.length;
  return events;
}

async function checkExport(host, both, views, code, afterClose = false) {
  const data = await readExport(host);
  const sensitive = ['中文合成测试', '双端联调', '队友收到', '联调标签', 'a'.repeat(512), code];
  const ids = [views[0].room_id, views[0].battle_id, ...views.map(v => v.viewer_player_id)]
    .filter(v => typeof v === 'string' && v.length > 0);
  const chat = JSON.stringify(data.chat_events ?? []);
  const body = JSON.stringify(data);
  const events = Array.isArray(data.chat_events) ? data.chat_events.length : 0;
  if (afterClose) {
    result.afterCloseEvents = events;
    result.afterCloseRoomId = data.room_id === views[0].room_id;
  } else {
    result.chatEvents = events;
    check(events > 0, 'missing-chat-events');
  }
  check(data.room_id !== views[0].room_id, 'export-room-id');
  if (mode === 'closed') {
    check(data.privacy === 'anonymized_for_chat_export' && data.room_id === null &&
      data.experiment_run_id === null, 'export-chat-mode');
    check(data.traces.some(t => t.events.some(e => e.source === 'server_runtime')), 'export-server-events');
    check(!/"(?:room_id|battle_id|player_id|command_id|trace_id|event_id|attempt_id|connection_trace_id)":/
      .test(JSON.stringify([data.traces, data.connection, data.certificate_result])), 'export-nested-ids');
  }
  check(!ids.some(id => body.includes(JSON.stringify(id))), 'export-identifiers');
  check(!ids.some(id => chat.includes(JSON.stringify(id))), 'chat-identifiers');
  const normalized = body.replace(/[\s:]/g, '').toLowerCase();
  check(!sensitive.some(text => body.includes(text)) && !normalized.includes(code), 'export-content');
  const stored = await both(page => page.evaluate(async strings => {
    const matches = value => strings.some(text => value.includes(text)) ||
      value.replace(/[\s:]/g, '').toLowerCase().includes(strings.at(-1));
    // Fresh, non-persistent Firefox profiles. Count stores without dumping names or contents.
    return {
      found: [JSON.stringify(localStorage), JSON.stringify(sessionStorage), document.cookie].some(matches),
      databases: indexedDB.databases ? (await indexedDB.databases()).length : null,
      caches: (await caches.keys()).length,
      workers: (await navigator.serviceWorker.getRegistrations()).length,
    };
  }, sensitive));
  check(stored.every(s => !s.found), 'web-storage');
  check(stored.every(s => s.databases === 0 && !s.caches && !s.workers), 'persistent-storage');
  result.emptyStores = stored.every(s => s.databases === 0 && !s.caches && !s.workers);
}

async function keyboard(host, guest) {
  stage = 'bytes';
  await sleep(1200);
  for (const text of ['', '   ', 'a'.repeat(513)]) {
    await host.fill('#chat-text', text);
    await expect(host.locator('#chat-send')).toBeDisabled();
  }
  for (const text of ['x', 'a'.repeat(512), '<b>联调标签</b>']) await send(host, guest, text);
  await expect(guest.locator('#chat-messages b')).toHaveCount(0);
  stage = 'composition';
  await guest.setViewportSize({ width: 960, height: 640 });
  await click(guest, 'chat-collapse');
  await expect(guest.locator('#chat-body')).toBeHidden();
  await click(guest, 'chat-collapse');
  const messages = incoming(host);
  const old = await messages.count();
  await guest.fill('#chat-text', '中文合成测试');
  await guest.dispatchEvent('#chat-text', 'compositionstart');
  await guest.press('#chat-text', 'Enter');
  await sleep(120);
  assert.equal(await messages.count(), old);
  await guest.dispatchEvent('#chat-text', 'compositionend');
  await guest.fill('#chat-text', '中文合成测试');
  await guest.press('#chat-text', 'Enter');
  await expect(messages).toHaveCount(old + 1);
  await expect(messages.last().locator('p')).toHaveText('中文合成测试');
}

async function replay(host, speed) {
  stage = 'replay';
  const count = await host.locator('.chat-message').count();
  const before = await timeline(host);
  await host.selectOption('#animation-speed', speed);
  assert.equal(await host.inputValue('#animation-speed'), speed);
  // Observe only state transitions during playback, never collect event contents.
  await host.evaluate(() => {
    const list = document.querySelector('#chat-trace-nodes');
    const states = () => [...list.querySelectorAll('button')].map(b => b.dataset.state).join(',');
    const initial = states();
    let changed = false;
    const observer = new MutationObserver(() => { changed ||= states() !== initial; });
    observer.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-state'] });
    window.finishChatProbe = () => { observer.disconnect(); return changed; };
  });
  await click(host, 'replay-animation');
  await sleep(Math.ceil(8000 / Number(speed)) + 250);
  const changed = await host.evaluate(() => window.finishChatProbe());
  check(before.length === 9 && changed, 'chat-replay-not-observed');
  assert.equal(await host.locator('.chat-message').count(), count);
}

// Only compare the public projection across seats. Keep private data in memory.
function compareViews(views, revision) {
  const publicViews = views.map(({ viewer_player_id, self_hand, ...shared }, index) => {
    const me = shared.players.find(p => p.player_id === viewer_player_id);
    assert.equal(me?.seat, index + 1);
    assert.equal(shared.revision, revision);
    assert.equal(shared.players.length, 2);
    assert.ok(shared.players.every(p => !('hand' in p) && !('self_hand' in p)));
    assert.equal(self_hand.length, me.hand_count);
    return shared;
  });
  assert.deepEqual(publicViews[0], publicViews[1]);
  assert.notEqual(views[0].viewer_player_id, views[1].viewer_player_id);
}

const commits = data => data.traces.flatMap(t => t.events).filter(e =>
  e.source === 'server_runtime' && e.node === 'state_commit' && e.outcome === 'passed').length;

async function exercise(browser) {
  const pages = await Promise.all([browser.newPage(), browser.newPage()]);
  const [host, guest] = pages;
  const both = fn => Promise.all(pages.map(fn));
  const locked = () => both(p => expect(p.locator('#chat-text')).toBeDisabled());
  const noise = pages.map(() => new Set());
  for (const [i, page] of pages.entries()) {
    page.setDefaultTimeout(7000);
    page.on('pageerror', () => result.errors++);
    page.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith('/noise/') && response.ok()) noise[i].add(path);
    });
  }
  const redesign = mode === 'extended' && process.env.SGL_CHAT_REDESIGN === '1'
    ? await import('./chat-presentation.mjs') : null;
  if (redesign) await both(redesign.observePresentation);
  stage = 'join';
  await both(p => p.goto('https://localhost:3000'));
  if (mode === 'eligibility') {
    stage = 'chat eligibility';
    const { checkEligibility } = await import('./chat-eligibility.mjs');
    result.gates = await host.evaluate(checkEligibility);
    return;
  }
  for (const page of pages) {
    await click(page, 'room-button');
    await expect(page.locator('#chat-entry-input')).toBeVisible();
    assert.equal(await page.isChecked('#chat-entry-input'), false);
    if (mode !== 'default') await page.check('#chat-entry-input');
    if (page === guest) {
      await page.locator('#room-form input[value=join]').check();
      await page.fill('#room-id-input', (await snapshot(host)).room_id);
    }
    await page.fill('#player-name', '联调');
    await page.click('#room-form button[type=submit]');
    await expect(page.locator('#phase-pill')).toHaveText('等待准备');
  }
  if (redesign) check(await redesign.selectedTopic(host, 'cert'), 'topic-after-connection');
  stage = 'battle';
  for (const page of pages) await click(page, 'ready-player');
  await click(host, 'start-battle');
  await both(p => expect(p.locator('#phase-pill')).toHaveText('玩家行动'));
  const views = await both(snapshot);
  assert.equal(views[0].room_id, views[1].room_id);
  compareViews(views, 5);
  const unchanged = async (expected = views) => assert.deepEqual(await both(snapshot), expected);
  const nextRound = async () => {
    stage = 'next round';
    await click(host, 'end-turn');
    await expect.poll(async () => {
      const view = await snapshot(host);
      return view.players.find(p => p.player_id === view.viewer_player_id).ended_turn;
    }).toBe(true);
    await expect(host.locator('#end-turn')).toBeDisabled();
    await expect(host.locator('.card:enabled')).toHaveCount(0);
    await click(guest, 'end-turn');
    await both(p => expect.poll(async () => (await snapshot(p)).round).toBe(2));
    await both(p => expect(p.locator('#phase-pill')).toHaveText('玩家行动'));
    const next = await both(snapshot);
    compareViews(next, next[0].revision);
    assert.ok(next[0].revision > views[0].revision);
    // The enemy logs one target per surviving player in the same commit.
    const attacks = next[0].public_log.filter(e => e.kind === 'enemy_action');
    assert.equal(attacks.length, 2);
    assert.ok(next[0].players.every(p => attacks.some(e => e.target_id === p.player_id)));
    result.enemyTurns = new Set(attacks.map(e => e.revision)).size;
    assert.equal(result.enemyTurns, 1);
    result.round = next[0].round;
    return next;
  };
  const play = async (expected = views) => {
    stage = 'authority';
    await unchanged(expected);
    const revision = expected[0].revision + 1;
    const before = commits(await readExport(host));
    stage = 'authority';
    assert.ok(await playOne(host));
    await both(p => expect.poll(async () => (await snapshot(p)).revision).toBe(revision));
    compareViews(await both(snapshot), revision);
    result.commits = commits(await readExport(host)) - before;
    check(result.commits === 1, 'single-game-commit');
    result.played = true;
  };
  if (mode === 'default') {
    await play();
    assert.ok(noise.every(files => files.size === 0));
    const data = await readExport(host);
    check(data.room_id === views[0].room_id && !('privacy' in data), 'single-export-room');
    check(data.traces.some(t => t.events.some(e => e.source === 'server_runtime' &&
      e.room_id === views[0].room_id)), 'single-export-events');
    return;
  }
  if (mode === 'records') {
    stage = 'local endpoints';
    const { checkChatRecords } = await import('./chat-records.mjs');
    const next = await checkChatRecords(pages, nextRound, unchanged, label => { stage = label; });
    await play(next);
    result.recordChecks = ['valid', 'duplicate', 'expired', 'stale', 'invalid', 'oversized'];
    return;
  }
  if (mode === 'feedback') {
    stage = 'isolated page feedback';
    const { checkChatFeedback } = await import('./chat-feedback.mjs');
    try { result.localChecks = await host.evaluate(checkChatFeedback); }
    catch (err) {
      const reason = /Error: (pending|unlock|display|nodes|auth|format|non-fatal block|locked and cleared|event privacy|重复|过期|旧代)\b/u.exec(err.message);
      if (reason) stage += ' ' + reason[1];
      throw err;
    }
    assert.equal(result.localChecks, 8);
    await play();
    return;
  }
  if (mode === 'silent') {
    await expect(host.locator('#chat-open')).toBeVisible();
    await play();
    assert.ok(noise.every(files => files.size === 0));
    await both(p => expect(p.locator('.chat-message')).toHaveCount(0));
    return;
  }
  const pair = async () => {
    stage = 'consent';
    await click(host, 'chat-open');
    await locked();
    await expect(host.locator('#chat-status')).toHaveText('等待队友同意');
    if (mode === 'timeout' || mode === 'cancel') {
      if (mode === 'cancel') await click(host, 'chat-cancel');
      else await sleep(32000);
      await expect(host.locator('#chat-open')).toBeVisible();
      await locked();
      await play();
      return;
    }
    stage = 'pair';
    await click(guest, 'chat-open');
    await both(p => expect(p.locator('#chat-verify')).toBeEnabled({ timeout: 16500 }));
    assert.ok(noise.every(files => files.has('/noise/worker.mjs') && files.has('/noise/chat_noise_bg.wasm')));
    const [a, b] = await both(fingerprint);
    assert.ok(a === b && /^[0-9a-f]{64}$/.test(a));
    const verify = async (page, code) => {
      await page.fill('#chat-fingerprint-input', code);
      await click(page, 'chat-verify');
    };
    stage = 'verify';
    if (mode === 'mismatch') {
      await verify(host, (a[0] === '0' ? '1' : '0') + a.slice(1));
      await sleep(750);
      await locked();
      await nodeEvidence(host, 'mismatch');
      await play();
      return;
    }
    await verify(host, b);
    await sleep(240);
    await locked();
    await verify(guest, a);
    await both(p => expect(p.locator('#chat-text')).toBeEnabled());
    return a;
  };
  if (mode === 'retry') {
    stage = 'cancel before retry';
    await click(host, 'chat-open');
    await expect(host.locator('#chat-status')).toHaveText('等待队友同意');
    await click(host, 'chat-cancel');
    await locked();
    await expect(host.locator('#chat-open')).toBeVisible();
    await both(p => expect(p.locator('.chat-message')).toHaveCount(0));
  }
  let declined;
  if (mode === 'decline') {
    stage = 'peer declines before verification';
    await click(host, 'chat-open');
    await expect(host.locator('#chat-status')).toHaveText('等待队友同意');
    await click(guest, 'chat-open');
    await both(p => expect(p.locator('#chat-verify')).toBeEnabled({ timeout: 16500 }));
    declined = await fingerprint(host);
    await click(guest, 'chat-cancel');
    await both(p => expect(p.locator('#chat-open')).toBeVisible());
    await locked();
    await both(p => expect(p.locator('.chat-message')).toHaveCount(0));
    await unchanged();
  }
  const a = await pair();
  if (mode === 'decline') {
    assert.ok(a && declined && a !== declined);
    result.reverified = true;
  }
  if (!a) return;
  if (mode === 'rooms') return { host, guest, pages, both, locked, views, pair, code: a };
  if (mode === 'burst') {
    stage = 'burst';
    await sleep(1100);
    const elapsed = await host.evaluate(() => {
      const start = performance.now(), input = document.querySelector('#chat-text');
      for (let i = 0; i < 6; i++) {
        input.value = '连续发送' + i;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('#chat-send').click();
      }
      return performance.now() - start;
    });
    assert.ok(elapsed < 1000);
    await expect(guest.locator('.chat-message')).toHaveCount(5);
    // The node and the composer's "not sent" warning are separate user-visible results.
    const block = host.locator('#chat-trace-nodes [data-chat-node="block"]');
    await expect(block).toContainText('超限');
    result.limited = true;
    const warning = host.locator('#chat-error');
    await sleep(250);
    check(await warning.isVisible() && (await warning.textContent()).includes('未发送'), 'limit-notice');
    await sleep(1100);
    check(await host.inputValue('#chat-text') === '连续发送5', 'lost-draft');
    check(await warning.isVisible() && (await warning.textContent()).includes('未发送'), 'notice-cleared');
    await expect(guest.locator('.chat-message')).toHaveCount(5);
    await host.fill('#chat-text', '改写草稿');
    check(!(await warning.textContent()).includes('未发送'), 'notice-after-edit');
  } else {
    stage = 'messages';
    let before;
    if (mode === 'extended') {
      await click(guest, 'pause-animation');
      assert.ok(await paused(guest));
      before = await timeline(guest);
    }
    if (redesign) {
      await host.locator('[data-chat-node="handshake"]').click();
      await expect(host.locator('#chat-focal-step')).toHaveText('02');
      await host.locator('[data-flow-tab="play"]').click();
    }
    await send(host, guest, '双端联调');
    if (redesign) {
      check(await redesign.selectedTopic(host, 'chat'), 'topic-after-send');
      const focus = host.locator('#chat-focal-step');
      const encrypted = host.locator('[data-chat-node="encrypt"]');
      const switched = await host.waitForFunction(() =>
        document.querySelector('#chat-focal-step')?.textContent.trim() === '05' &&
        document.querySelector('[data-chat-node="encrypt"]')?.getAttribute('aria-pressed') === 'true',
      undefined, { timeout: 1800 }).then(() => true, error => {
        if (error.name !== 'TimeoutError') throw error;
        return false;
      });
      check(switched, 'message-focus-after-handshake');
      // An incoming reply must leave the open guide and its reading position alone.
      await encrypted.click();
      await host.locator('#open-aes-guide').click();
      await expect(host.locator('#guide-overlay')).toBeVisible();
      await expect(focus).toHaveText('05');
    }
    await send(guest, host, '队友收到');
    if (redesign) {
      await expect(host.locator('#guide-overlay')).toBeVisible();
      await host.keyboard.press('Escape');
      await expect(host.locator('#open-aes-guide')).toBeFocused();
      await expect(host.locator('#chat-focal-step')).toHaveText('05');
    }
    if (mode === 'extended') {
      const after = await timeline(guest);
      result.passedNodes = [before, after].map(states => states.filter(s => s === 'passed').length);
      check(await paused(guest) && before.length === 9 && before.join() === after.join(), 'chat-pause');
      if (await paused(guest)) await click(guest, 'pause-animation');
    }
    if (mode === 'transition') {
      const { changeBattle } = await import('./chat-transition.mjs');
      result.transitions = await changeBattle({ pages, views, expect, snapshot, playOne, click,
        pair, send, fingerprint, compareViews, first: a, stage: label => { stage = label; } });
      return;
    }
    if (mode === 'stop' || mode === 'disconnect') {
      stage = 'active ' + mode;
      assert.deepEqual(await both(snapshot), views);
      if (mode === 'stop') {
        const stopped = await room.stop();
        room = null;
        counters(stopped.lines);
      } else await guest.close();
      for (const p of mode === 'stop' ? pages : [host]) {
        await expect(p.locator('#chat-text')).toBeDisabled();
        await expect(p.locator('.chat-message')).toHaveCount(0);
        await expect(p.locator('#chat-fingerprint')).not.toContainText(a.slice(0, 4));
      }
      result.lockedAfterLoss = true;
      return;
    }
    stage = 'markers';
    await click(host, 'chat-mark-focus');
    await expect(guest.locator('#chat-messages')).toContainText('集火');
    await click(guest, 'chat-mark-heal');
    await expect(host.locator('#chat-messages')).toContainText('治疗');
    if (mode === 'extended') {
      await keyboard(host, guest);
      await checkExport(host, both, views, a);
      const events = await nodeEvidence(host, 'extended');
      // The narrow layout puts both export and replay inside the side drawer.
      const drawer = guest.locator('[data-toggle=flow]');
      await drawer.click();
      await expect(guest.locator('#flow-panel')).toBeVisible();
      await nodeEvidence(guest, 'extended', true);
      await drawer.click();
      await expect(guest.locator('#flow-panel')).toBeHidden();
      result.nodePanels = 2;
      const previous = commits(await readExport(host));
      if (redesign) {
        stage = 'chat-presentation';
        check(await redesign.selectedTopic(host, 'chat'), 'topic-after-chat');
        const messages = await host.locator('.chat-message').count();
        result.wrongFocus = await redesign.checkFocus(host);
        check(!result.wrongFocus.length, 'node-number');
        check((await host.locator('.chat-message').count()) === messages, 'node-click-added-message');
      }
      for (const speed of ['1', '2', '4']) await replay(host, speed);
      const afterReplay = await readExport(host);
      assert.deepEqual(afterReplay.chat_events, events);
      assert.equal(commits(afterReplay), previous);
      result.speeds = [1, 2, 4];
    }
  }
  if (mode === 'burst') {
    stage = 'peer pause';
    await guest.selectOption('#animation-speed', '4');
    await click(guest, 'pause-animation');
    assert.ok(await paused(guest));
  }
  await play();
  if (redesign) check(await redesign.selectedTopic(host, 'play'), 'topic-after-play');
  if (mode === 'burst') {
    stage = 'peer updated while paused';
    assert.ok(await paused(guest));
    assert.equal(await guest.inputValue('#animation-speed'), '4');
    await click(guest, 'pause-animation');
    assert.ok(!await paused(guest));
    result.pausedPeerUpdated = true;
  }
  if (mode === 'closed') await checkExport(host, both, views, a);
  stage = 'close';
  await both(p => expect(p.locator('#chat-trace-mount .chat-flow-node')).toHaveCount(9));
  await click(host, 'chat-close');
  await locked();
  assert.equal((await snapshot(guest)).revision, 6);
  if (redesign) {
    result.presentation = await redesign.checkPresentation(pages);
    check(!Object.values(result.presentation).some(Boolean), 'sensitive-presentation-state');
  }
  if (mode === 'burst') await nextRound();
  // An empty chat history does not turn the current /game-chat transport into /game.
  if (mode === 'closed') {
    await both(p => expect(p.locator('.chat-message')).toHaveCount(0));
    assert.equal((await snapshot(host)).room_id, views[0].room_id);
    await checkExport(host, both, views, a, true);
  }
}

// Check two same-name pairs via visible messages, without intercepting their streams.
async function rooms(browser) {
  const left = await exercise(browser);
  const right = await exercise(browser);
  stage = 'two-rooms';
  assert.notEqual(left.views[0].room_id, right.views[0].room_id);
  assert.notEqual(left.code, right.code);
  const exchange = async ({ host, guest }, tag) => {
    await send(host, guest, tag + '甲');
    await send(guest, host, tag + '乙');
  };
  const close = async group => {
    await click(group.host, 'chat-close');
    await group.locked();
    await group.both(p => expect(p.locator('.chat-message')).toHaveCount(0));
  };
  const checkMessages = async (group, count, other) => {
    await group.both(p => expect(incoming(p)).toHaveCount(count));
    await group.both(p => expect(p.locator('#chat-messages')).not.toContainText(other));
  };
  await Promise.all([exchange(left, '左一'), exchange(right, '右一')]);
  await checkMessages(left, 1, '右');
  await checkMessages(right, 1, '左');
  stage = 'one-room-closed';
  await close(left);
  await exchange(right, '右二');
  await checkMessages(left, 0, '右');
  stage = 'reopen';
  const fresh = await left.pair();
  assert.ok(fresh && fresh !== left.code && fresh !== right.code);
  await exchange(left, '左二');
  await checkMessages(left, 1, '右');
  await checkMessages(right, 2, '左');
  for (const group of [right, left]) {
    assert.deepEqual(await group.both(snapshot), group.views);
    await close(group);
  }
  stage = 'leave-rooms';
  for (const page of [...left.pages, ...right.pages]) {
    await click(page, 'leave-game');
    await click(page, 'confirm-leave');
    await expect(page.locator('#notice-text')).toContainText('已离开');
  }
  result.rooms = 2;
}

function counters(lines) {
  const expected = records.get(mode);
  for (const key of ['forwarded', 'written']) {
    const pattern = new RegExp('^event=chat_' + key + ' records=([0-9]+)$');
    result[key] = lines.reduce((n, line) => n + Number(pattern.exec(line)?.[1] ?? 0), 0);
    check(result[key] === expected, key);
  }
  if (mode === 'rooms') {
    const generations = key => lines.filter(line => line.startsWith('event=chat_' + key + ' '))
      .map(line => Number(/generation=([0-9]+)/.exec(line)?.[1]));
    check(generations('bound').join() === '1,1,2', 'bound-generations');
    check(generations('closed').join() === '1,1,2', 'closed-generations');
    result.cleaned = lines.filter(line => line.startsWith('event=room_cleaned ')).length;
    check(result.cleaned === 2, 'room-cleanup');
    check(lines.includes('event=room_shutdown rooms=0 connections=0 bindings=0 cache_entries=0 ai_tasks=0'),
      'room-shutdown');
    return;
  }
  if (mode === 'eligibility') {
    const count = name => lines.filter(line => line.startsWith('event=room_' + name + ' ')).length;
    result.decisions = count('decided');
    // Two SetReady and one StartBattle. No EndTurn reached the game actor.
    check(result.decisions === 3, 'game-decisions');
  }
  if (mode === 'transition') {
    const count = kind => lines.filter(l => l.startsWith('event=chat_' + kind + ' ')).length;
    result.bound = count('bound');
    result.closed = count('closed');
    check(result.bound === 2 && result.closed === 2, 'two-bindings-cleaned');
    check(lines.includes('event=room_reclaimed rooms=0 bindings=0 cache_entries=0 ai_tasks=0'), 'reclaimed');
    return;
  }
  if (mode === 'decline') {
    const bindings = lines.filter(line => line.startsWith('event=chat_bound '));
    const closed = lines.filter(line => line.startsWith('event=chat_closed '));
    check(bindings.length === 2 && closed.length === 2, 'rebound');
    check(closed[0] === 'event=chat_closed generation=1 cause=CANCELLED', 'decline');
    check(closed[1] === 'event=chat_closed generation=2 cause=ENDED', 'close-after-retry');
    check(!lines.slice(0, lines.indexOf(bindings[1])).some(l => /^event=chat_(forwarded|written) /.test(l)),
      'records-before-consent');
    return;
  }
  const bound = expected > 0 || mode === 'mismatch';
  check(lines.filter(line => line.startsWith('event=chat_bound ')).length === Number(bound), 'bindings');
  if (bound) {
    const cause = expected > 0 ? 'ENDED' : 'AUTH_FAILED';
    check(lines.includes('event=chat_closed generation=1 cause=' + cause), 'close-cause');
  }
}

try {
  stage = 'https-listen';
  stop = await serveStatic();
  stage = 'room-start';
  if (existsSync(resolve('tests/s6/ordinary.mjs'))) {
    const { ordinaryRoom } = await local('tests/s6/ordinary.mjs');
    room = await ordinaryRoom(process.cwd(), startup);
  } else room = await startRoom(process.cwd());
  stage = 'browser-start';
  await withFirefox(mode === 'rooms' ? rooms : exercise);
} catch {
  result.failures.push(stage);
} finally {
  if (room) {
    try { counters((await room.stop()).lines); } catch { result.failures.push('shutdown'); }
  }
  if (stop) {
    try { await stop(); } catch { result.failures.push('static-stop'); }
  }
  if (startup.length) {
    const { readiness, forced, udp_rebound, exit, room_exit } = startup[0];
    result.startup = { outcome: readiness.outcome, last: readiness.last,
      ms: readiness.elapsed_ms, forced, udp_rebound, exit, room_exit };
    check(!forced && udp_rebound && exit === 0 && room_exit === 0, 'room-cleanup');
  }
  check(result.errors === 0, 'page-errors');
  console.log(JSON.stringify(result));
  if (result.failures.length) process.exitCode = 1;
}
