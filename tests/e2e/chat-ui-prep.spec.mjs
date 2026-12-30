import { test, expect } from '@playwright/test';

const FP = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const BATTLE = '11111111-1111-4111-8111-111111111111';

async function mountChat(page, { available = true } = {}) {
  await page.goto('/');
  await page.evaluate(async ({ available, fp, battle }) => {
    localStorage.clear();
    sessionStorage.clear();
    const ui = await import('/chat/ui.mjs');
    const model = await import('/chat/model.mjs');
    // The formal page already mounts the production chat panels; isolate this
    // temporary preview harness from them so duplicate IDs do not collide.
    document.querySelector('#chat-mount')?.remove();
    document.querySelector('#chat-trace-mount')?.remove();
    const host = document.createElement('div');
    host.id = 'chat-test-host';
    const mount = document.createElement('section');
    mount.id = 'chat-test-mount';
    host.append(mount);
    document.querySelector('.game-panel').append(host);
    const trace = document.createElement('section');
    trace.id = 'chat-trace-test';
    document.querySelector('.flow-panel').append(trace);
    window.__FP = fp;
    window.__intents = [];
    window.__xss = 0;
    window.__snapshot = { battle_id: battle, round: 3 };
    window.__onIntent = intent => { window.__intents.push(intent); };
    window.__chat = ui.createTacticsChat({
      mount, traceMount: trace, available,
      getSnapshot: () => window.__snapshot,
      onIntent: intent => window.__onIntent(intent),
    });
    window.__model = model;
    window.__state = model.createChatState();
    window.__apply = next => { window.__state = next; window.__chat.setState(next); };
    window.__unlockGen = generation => {
      let s = model.bindChat(model.createChatState(), { generation, role: 'initiator' });
      s = model.setFingerprint(s, window.__FP);
      s = model.verifyLocalFingerprint(s, window.__FP).state;
      s = model.markConfirmSent(s);
      const got = model.receiveChatContent(s, { v: 1, generation, direction: 'r2i', seq: 1, kind: 'confirm' }, window.__snapshot);
      window.__apply(got.state);
      return got.state;
    };
    window.__unlock = () => window.__unlockGen(7);
    window.__chat.setState(window.__state);
  }, { available, fp: FP, battle: BATTLE });
}

test('chat panel starts locked and never offers plaintext fallback', async ({ page }) => {
  await mountChat(page);
  await expect(page.locator('#chat-status')).toHaveText('尚未开启');
  await expect(page.locator('#chat-text')).toBeDisabled();
  await expect(page.locator('#chat-send')).toBeDisabled();
  await expect(page.locator('#chat-mark-focus')).toBeDisabled();
  await expect(page.locator('#chat-mark-heal')).toBeDisabled();
  await expect(page.locator('#chat-identity')).toBeHidden();
  await expect(page.locator('#chat-open')).toBeEnabled();
  await page.locator('#chat-open').click();
  await expect.poll(() => page.evaluate(() => window.__intents)).toEqual([{ type: 'open' }]);

  await page.evaluate(() => window.__apply({ ...window.__model.createChatState(), available: false }));
  await expect(page.locator('#chat-open')).toBeDisabled();
  await expect(page.locator('#chat-hint')).toContainText('不会回退明文');
  await expect(page.locator('#chat-error')).toContainText('不会回退明文');
  await expect(page.locator('#chat-text')).toBeDisabled();
});

test('fingerprint verification rejects mismatch and unlocks only after encrypted peer confirm', async ({ page }) => {
  await mountChat(page);
  await page.evaluate(() => {
    let s = window.__model.bindChat(window.__model.createChatState(), { generation: 7, role: 'initiator' });
    s = window.__model.setFingerprint(s, window.__FP);
    window.__apply(s);
  });
  await expect(page.locator('#chat-status')).toHaveText('待核对身份');
  await expect(page.locator('#chat-identity')).toBeVisible();
  await expect(page.locator('#chat-fingerprint')).toHaveText(FP.match(/.{4}/g).join(' '));
  await expect(page.locator('#chat-local-state')).toHaveText('待核对');
  await expect(page.locator('#chat-text')).toBeDisabled();

  await page.locator('#chat-fingerprint-input').fill('deadbeef');
  await page.locator('#chat-verify').click();
  await expect.poll(() => page.evaluate(() => window.__intents.at(-1))).toEqual({ type: 'verify', fingerprint: 'deadbeef' });
  await page.evaluate(() => {
    const result = window.__model.verifyLocalFingerprint(window.__state, 'deadbeef');
    window.__apply(result.state);
  });
  await expect(page.locator('#chat-status')).toHaveText('已停止');
  await expect(page.locator('#chat-error')).toContainText('身份认证失败');
  await expect(page.locator('#chat-text')).toBeDisabled();
  await expect(page.locator('#chat-open')).toBeVisible();

  await page.evaluate(() => {
    let s = window.__model.bindChat(window.__model.createChatState(), { generation: 7, role: 'initiator' });
    s = window.__model.setFingerprint(s, window.__FP);
    window.__apply(s);
  });
  await page.locator('#chat-fingerprint-input').fill(FP);
  await page.locator('#chat-verify').click();
  await expect.poll(() => page.evaluate(() => window.__intents.at(-1))).toEqual({ type: 'verify', fingerprint: FP });
  await page.evaluate(() => {
    const verified = window.__model.verifyLocalFingerprint(window.__state, window.__FP);
    window.__apply(verified.state);
  });
  await expect(page.locator('#chat-local-state')).toHaveText('已核对');
  await expect(page.locator('#chat-peer-state')).toHaveText('待确认');
  await expect(page.locator('#chat-status')).toHaveText('等待对方确认');
  await expect(page.locator('#chat-text')).toBeDisabled();
  await expect(page.locator('#chat-fingerprint-input')).toBeDisabled();

  await page.evaluate(() => {
    const sent = window.__model.markConfirmSent(window.__state);
    const got = window.__model.receiveChatContent(sent, { v: 1, generation: 7, direction: 'r2i', seq: 1, kind: 'confirm' }, window.__snapshot);
    window.__apply(got.state);
  });
  await expect(page.locator('#chat-status')).toHaveText('已核验，可发送');
  await expect(page.locator('#chat-text')).toBeEnabled();
  await expect(page.locator('#chat-mark-focus')).toBeEnabled();
  await expect(page.locator('#chat-error')).toHaveText('');
});

test('text, Chinese IME, markers, byte limits and plain-text history stay inside the chat panel', async ({ page }) => {
  await mountChat(page);
  await page.evaluate(() => window.__unlock());

  await page.locator('#chat-text').fill('中路优先');
  await expect(page.locator('#chat-counter')).toHaveText('12 / 512 字节');
  await expect(page.locator('#chat-send')).toBeEnabled();

  const ime = await page.evaluate(() => {
    const ta = document.querySelector('#chat-text');
    const before = window.__intents.length;
    ta.focus();
    ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    ta.value = '输入法组合';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    const afterEnter = window.__intents.length;
    ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    return { before, afterEnter, after: window.__intents.length };
  });
  expect(ime.afterEnter).toBe(ime.before);
  await expect.poll(() => page.evaluate(() => window.__intents.at(-1))).toEqual({ type: 'send-text', text: '输入法组合' });
  await expect(page.locator('#chat-text')).toHaveValue('');
  await expect(page.locator('#chat-counter')).toHaveText('0 / 512 字节');

  const count = await page.evaluate(() => window.__intents.length);
  await page.locator('#chat-text').fill('换行');
  await page.locator('#chat-text').press('Shift+Enter');
  expect(await page.evaluate(() => window.__intents.length)).toBe(count);

  await page.locator('#chat-text').fill('a'.repeat(513));
  await expect(page.locator('#chat-counter')).toHaveText('513 / 512 字节');
  await expect(page.locator('#chat-counter')).toHaveClass(/over/);
  await expect(page.locator('#chat-send')).toBeDisabled();
  await expect(page.locator('#chat-error')).toContainText('512');
  await page.locator('#chat-text').fill('   ');
  await expect(page.locator('#chat-send')).toBeDisabled();
  await expect(page.locator('#chat-error')).toContainText('空白');
  await page.locator('#chat-text').fill('a'.repeat(512));
  await expect(page.locator('#chat-send')).toBeEnabled();
  await expect(page.locator('#chat-error')).toHaveText('');
  await page.locator('#chat-text').fill('');
  await expect(page.locator('#chat-send')).toBeDisabled();

  await page.locator('#chat-mark-focus').click();
  await page.locator('#chat-mark-heal').click();
  await expect.poll(() => page.evaluate(() => window.__intents.slice(-2))).toEqual([
    { type: 'send-marker', mark: 'focus' }, { type: 'send-marker', mark: 'heal' },
  ]);

  await page.evaluate(() => {
    const text = { v: 1, generation: 7, direction: 'r2i', seq: 2, kind: 'text', text: '<img src=x onerror="window.__xss=1"> **纯文本**' };
    const first = window.__model.receiveChatContent(window.__state, text, window.__snapshot);
    const marker = { v: 1, generation: 7, direction: 'r2i', seq: 3, kind: 'marker', battle_id: window.__snapshot.battle_id, round: 3, mark: 'heal' };
    const second = window.__model.receiveChatContent(first.state, marker, window.__snapshot);
    window.__apply(second.state);
  });
  await expect(page.locator('#chat-messages .chat-message')).toHaveCount(2);
  await expect(page.locator('#chat-messages .chat-message.text p')).toHaveText('<img src=x onerror="window.__xss=1"> **纯文本**');
  await expect(page.locator('#chat-messages .chat-message.marker p')).toHaveText('求治疗');
  expect(await page.locator('#chat-messages img').count()).toBe(0);
  expect(await page.locator('#chat-messages strong').count()).toBe(0);
  expect(await page.evaluate(() => window.__xss)).toBe(0);

  await page.evaluate(() => {
    const stale = { v: 1, generation: 7, direction: 'r2i', seq: 4, kind: 'marker', battle_id: window.__snapshot.battle_id, round: 2, mark: 'focus' };
    const got = window.__model.receiveChatContent(window.__state, stale, window.__snapshot);
    window.__apply(got.state);
    window.__chat.notice(got.code);
  });
  await expect(page.locator('#chat-messages .chat-message')).toHaveCount(2);
  await expect(page.locator('#chat-error')).toContainText('标记已过期');
});

test('session end, auth failure and generation changes clear drafts, verify input and old display', async ({ page }) => {
  await mountChat(page);
  await page.evaluate(() => {
    let s = window.__model.bindChat(window.__model.createChatState(), { generation: 7, role: 'initiator' });
    s = window.__model.setFingerprint(s, window.__FP);
    window.__apply(s);
  });
  await expect(page.locator('#chat-status')).toHaveText('待核对身份');
  await page.locator('#chat-fingerprint-input').fill('wrong-fingerprint');
  await page.evaluate(() => {
    const failed = window.__model.verifyLocalFingerprint(window.__state, 'wrong-fingerprint');
    window.__apply(failed.state);
  });
  await expect(page.locator('#chat-error')).toContainText('身份认证失败');
  await expect(page.locator('#chat-fingerprint-input')).toHaveValue('');
  await expect(page.locator('#chat-text')).toHaveValue('');
  await expect(page.locator('#chat-identity')).toBeHidden();

  await page.evaluate(() => {
    window.__unlockGen(7);
    const got = window.__model.receiveChatContent(window.__state, {
      v: 1, generation: 7, direction: 'r2i', seq: 2, kind: 'text', text: '第7代旧消息',
    }, window.__snapshot);
    window.__apply(got.state);
    window.__chat.setEvents([window.__model.chatEvent({
      alias: 'C1', node: 'deliver', source: 'receiver', result: 'delivered', direction: 'r2i', seq: 2,
    })]);
  });
  await page.locator('#chat-text').fill('第7代未发送草稿');
  await expect(page.locator('#chat-messages .chat-message')).toHaveCount(1);
  await expect(page.locator('[data-chat-node="deliver"] .node-state')).toHaveText('已交付');

  await page.evaluate(() => {
    const got = window.__model.receiveChatContent(window.__state, {
      v: 1, generation: 7, direction: 'r2i', seq: 3, kind: 'text', text: '第7代第二条',
    }, window.__snapshot);
    window.__apply(got.state);
  });
  await expect(page.locator('#chat-text')).toHaveValue('第7代未发送草稿');

  await page.evaluate(() => window.__apply(window.__model.endChat(window.__state, 'AUTH_FAILED')));
  await expect(page.locator('#chat-status')).toHaveText('已停止');
  await expect(page.locator('#chat-error')).toContainText('身份认证失败');
  await expect(page.locator('#chat-text')).toHaveValue('');
  await expect(page.locator('#chat-counter')).toHaveText('0 / 512 字节');
  await expect(page.locator('#chat-fingerprint-input')).toHaveValue('');
  await expect(page.locator('#chat-identity')).toBeHidden();
  await expect(page.locator('#chat-messages .chat-message')).toHaveCount(0);
  await expect(page.locator('[data-chat-node="deliver"] .node-state')).toHaveText('未发生');
  await expect(page.locator('#chat-send')).toBeDisabled();

  await page.evaluate(() => window.__unlockGen(8));
  await expect(page.locator('#chat-status')).toHaveText('已核验，可发送');
  await expect(page.locator('#chat-text')).toHaveValue('');
  await expect(page.locator('#chat-send')).toBeDisabled();
  await expect(page.locator('#chat-messages .chat-message')).toHaveCount(0);
  const before = await page.evaluate(() => window.__intents.length);
  await page.evaluate(() => {
    const ta = document.querySelector('#chat-text');
    ta.focus();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(50);
  expect(await page.evaluate(() => window.__intents.length)).toBe(before);
});

test('marker buttons require UUID v4 snapshots and stale send callbacks cannot overwrite new drafts', async ({ page }) => {
  await mountChat(page);
  await page.evaluate(() => window.__unlock());
  await expect(page.locator('#chat-mark-focus')).toBeEnabled();
  await page.evaluate(() => {
    window.__snapshot = { battle_id: 'invalid-id', round: 3 };
    window.__apply({ ...window.__state });
  });
  await expect(page.locator('#chat-mark-focus')).toBeDisabled();
  await expect(page.locator('#chat-mark-heal')).toBeDisabled();
  const markerIntents = await page.evaluate(() => window.__intents.length);
  await page.locator('#chat-mark-focus').evaluate(el => el.click());
  expect(await page.evaluate(() => window.__intents.length)).toBe(markerIntents);

  await page.evaluate(() => {
    const got = window.__model.receiveChatContent(window.__state, {
      v: 1, generation: 7, direction: 'r2i', seq: 2, kind: 'marker', battle_id: 'invalid-id', round: 3, mark: 'focus',
    }, window.__snapshot);
    window.__apply(got.state);
    window.__chat.notice(got.code);
  });
  await expect(page.locator('#chat-error')).toContainText('内容不符合要求');
  await expect(page.locator('#chat-status')).toHaveText('已停止');
  await expect(page.locator('#chat-messages .chat-message')).toHaveCount(0);

  await page.evaluate(() => {
    window.__snapshot = { battle_id: '11111111-1111-4111-8111-111111111111', round: 3 };
    window.__unlockGen(8);
  });
  await expect(page.locator('#chat-mark-focus')).toBeEnabled();
  await page.locator('#chat-mark-focus').click();
  await expect.poll(() => page.evaluate(() => window.__intents.at(-1))).toEqual({ type: 'send-marker', mark: 'focus' });

  await page.evaluate(() => {
    window.__onIntent = intent => {
      window.__intents.push(intent);
      if (intent.type === 'send-text') return new Promise((resolve, reject) => { window.__resolveOldSend = resolve; window.__rejectOldSend = reject; });
    };
  });
  await page.locator('#chat-text').fill('第8代待发');
  await page.locator('#chat-send').click();
  await expect.poll(() => page.evaluate(() => typeof window.__resolveOldSend)).toBe('function');
  await page.evaluate(() => window.__unlockGen(9));
  await expect(page.locator('#chat-text')).toHaveValue('');
  await page.locator('#chat-text').fill('第9代新草稿');
  await page.evaluate(() => window.__resolveOldSend(true));
  await page.waitForTimeout(50);
  await expect(page.locator('#chat-text')).toHaveValue('第9代新草稿');
  await expect(page.locator('#chat-error')).toHaveText('');

  await page.locator('#chat-send').click();
  await expect.poll(() => page.evaluate(() => typeof window.__rejectOldSend)).toBe('function');
  await page.evaluate(() => window.__unlockGen(10));
  await page.locator('#chat-text').fill('第10代新草稿');
  await page.evaluate(() => window.__rejectOldSend(new Error('旧代发送失败')));
  await page.waitForTimeout(50);
  await expect(page.locator('#chat-text')).toHaveValue('第10代新草稿');
  await expect(page.locator('#chat-error')).toHaveText('');

  await page.evaluate(() => {
    window.__onIntent = intent => { window.__intents.push(intent); return false; };
  });
  await page.locator('#chat-text').fill('同代失败保留草稿');
  await page.locator('#chat-send').click();
  await expect.poll(() => page.evaluate(() => window.__intents.at(-1))).toEqual({ type: 'send-text', text: '同代失败保留草稿' });
  await expect(page.locator('#chat-text')).toHaveValue('同代失败保留草稿');
  await expect(page.locator('#chat-send')).toBeEnabled();

  await page.evaluate(() => {
    window.__onIntent = intent => { window.__intents.push(intent); return Promise.reject(new Error('超出频率或队列限制')); };
  });
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-error')).toContainText('超出频率或队列限制');
  await expect(page.locator('#chat-text')).toHaveValue('同代失败保留草稿');
  await expect(page.locator('#chat-send')).toBeEnabled();

  await page.evaluate(() => window.__chat.notice('LIMIT'));
  await expect(page.locator('#chat-error')).toContainText('超出频率或队列限制');
  await expect(page.locator('#chat-text')).toHaveValue('同代失败保留草稿');
});

test('late same-generation send success keeps newer drafts and rate-limit notices', async ({ page }) => {
  await mountChat(page);
  await page.evaluate(() => window.__unlock());

  await page.evaluate(() => {
    window.__onIntent = intent => { window.__intents.push(intent); return true; };
  });
  await page.locator('#chat-text').fill('未改原稿');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-text')).toHaveValue('');
  await expect(page.locator('#chat-error')).toHaveText('');

  const setupDeferred = async () => page.evaluate(() => {
    window.__pendingSend = [];
    window.__onIntent = intent => {
      window.__intents.push(intent);
      if (intent.type !== 'send-text') return true;
      return new Promise(resolve => { window.__pendingSend.push(resolve); });
    };
  });

  // 点击发送后编辑新草稿，旧成功回调不能清空新草稿
  await setupDeferred();
  await page.locator('#chat-text').fill('点击原稿');
  await page.locator('#chat-send').click();
  await expect.poll(() => page.evaluate(() => window.__pendingSend.length)).toBe(1);
  await page.locator('#chat-text').fill('点击新草稿');
  await page.evaluate(() => window.__pendingSend.shift()(true));
  await page.waitForTimeout(50);
  await expect(page.locator('#chat-text')).toHaveValue('点击新草稿');
  await expect(page.locator('#chat-error')).toHaveText('');

  // Enter 提交后编辑新草稿，旧成功回调不能清空新草稿
  await page.locator('#chat-text').fill('回车原稿');
  await page.locator('#chat-text').focus();
  await page.locator('#chat-text').press('Enter');
  await expect.poll(() => page.evaluate(() => window.__pendingSend.length)).toBe(1);
  await page.locator('#chat-text').fill('回车新草稿');
  await page.evaluate(() => window.__pendingSend.shift()(true));
  await page.waitForTimeout(50);
  await expect(page.locator('#chat-text')).toHaveValue('回车新草稿');
  await expect(page.locator('#chat-error')).toHaveText('');

  // 编辑后再改回相同文本，仍视为新草稿
  await page.locator('#chat-text').fill('');
  await page.locator('#chat-text').fill('改回原稿');
  await page.locator('#chat-send').click();
  await expect.poll(() => page.evaluate(() => window.__pendingSend.length)).toBe(1);
  await page.locator('#chat-text').fill('中间草稿');
  await page.locator('#chat-text').fill('改回原稿');
  await page.evaluate(() => window.__pendingSend.shift()(true));
  await page.waitForTimeout(50);
  await expect(page.locator('#chat-text')).toHaveValue('改回原稿');
  await expect(page.locator('#chat-error')).toHaveText('');

  // 第二条被限流后，第一条成功回调不能清草稿或覆盖限流提示
  await page.evaluate(() => {
    window.__sendCount = 0;
    window.__onIntent = intent => {
      window.__intents.push(intent);
      if (intent.type !== 'send-text') return true;
      window.__sendCount += 1;
      if (window.__sendCount === 1) return new Promise(resolve => { window.__resolveFirstSend = resolve; });
      window.__chat.notice('LIMIT');
      return false;
    };
  });
  await page.locator('#chat-text').fill('第一条原稿');
  await page.locator('#chat-send').click();
  await expect.poll(() => page.evaluate(() => typeof window.__resolveFirstSend)).toBe('function');
  const beforeSecond = await page.evaluate(() => window.__intents.filter(i => i.type === 'send-text').length);
  await page.locator('#chat-text').fill('第二条草稿');
  await page.locator('#chat-send').click();
  await expect.poll(() => page.evaluate(() => window.__intents.filter(i => i.type === 'send-text').length)).toBe(beforeSecond + 1);
  await expect(page.locator('#chat-text')).toHaveValue('第二条草稿');
  await expect(page.locator('#chat-error')).toContainText('超出频率或队列限制');
  await page.evaluate(() => window.__resolveFirstSend(true));
  await page.waitForTimeout(50);
  await expect(page.locator('#chat-text')).toHaveValue('第二条草稿');
  await expect(page.locator('#chat-error')).toContainText('超出频率或队列限制');
});

test('pause freezes chat trace while messages continue; resume and replay follow player controls', async ({ page }) => {
  await mountChat(page);
  const timeline = () => page.locator('#chat-trace-test .chat-flow-node').evaluateAll(buttons => buttons.map(b => b.dataset.state).join(','));
  await page.evaluate(() => {
    window.__unlock();
    const m = window.__model;
    window.__chat.setEvents([
      m.chatEvent({ alias: 'C1', node: 'select', source: 'client', result: 'tactics' }),
      m.chatEvent({ alias: 'C1', node: 'handshake', source: 'client', result: 'started' }),
      m.chatEvent({ alias: 'C1', node: 'derive', source: 'client', result: 'ready' }),
      m.chatEvent({ alias: 'C1', node: 'verify', source: 'client', result: 'verified' }),
    ]);
  });
  await expect(page.locator('#chat-trace-test [data-chat-node="verify"] .node-state')).toHaveText('已确认');
  await page.locator('#pause-animation').click();
  await expect(page.locator('#pause-animation')).toHaveAttribute('aria-label', '继续动画');
  const frozen = await timeline();
  await page.evaluate(() => {
    const m = window.__model;
    window.__apply({ ...window.__state, history: [{ kind: 'text', text: '暂停期间收到', generation: 7, direction: 'r2i', seq: 2 }] });
    window.__chat.setEvents([
      ...window.__chat.getEvents(),
      m.chatEvent({ alias: 'C1', node: 'encrypt', source: 'sender', result: 'written', direction: 'i2r', seq: 2 }),
      m.chatEvent({ alias: 'C1', node: 'relay', source: 'server', result: 'written', direction: 'i2r', seq: 2 }),
      m.chatEvent({ alias: 'C1', node: 'authenticate', source: 'receiver', result: 'passed', direction: 'i2r', seq: 2 }),
      m.chatEvent({ alias: 'C1', node: 'deliver', source: 'receiver', result: 'delivered', direction: 'i2r', seq: 2 }),
    ]);
  });
  await expect(page.locator('#chat-messages')).toContainText('暂停期间收到');
  expect(await timeline()).toBe(frozen);
  await expect(page.locator('#chat-error')).toHaveText('');
  await page.locator('#pause-animation').click();
  await expect(page.locator('#chat-trace-test [data-chat-node="encrypt"] .node-state')).toHaveText('已写出');
  await expect(page.locator('#chat-trace-test [data-chat-node="deliver"] .node-state')).toHaveText('已交付');

  const beforeIntents = await page.evaluate(() => window.__intents.length);
  const messageCount = await page.locator('#chat-messages .chat-message').count();
  await page.selectOption('#animation-speed', '4');
  await page.evaluate(() => {
    const list = document.querySelector('#chat-trace-test .chat-trace-nodes');
    const states = () => [...list.querySelectorAll('button')].map(b => b.dataset.state).join(',');
    const initial = states();
    let changes = 0;
    const observer = new MutationObserver(() => { if (states() !== initial) changes += 1; });
    observer.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-state'] });
    window.__finishReplayProbe = () => { observer.disconnect(); return changes; };
  });
  await page.locator('#replay-animation').click();
  // Replay starts from the beginning and redraws the stored sanitized events.
  await expect(page.locator('#chat-trace-test [data-chat-node="select"]')).toHaveAttribute('data-state', 'passed', { timeout: 5000 });
  await expect(page.locator('#chat-trace-test [data-chat-node="deliver"] .node-state')).toHaveText('已交付', { timeout: 5000 });
  expect(await page.evaluate(() => window.__finishReplayProbe())).toBeGreaterThan(0);
  await expect(page.locator('#chat-messages .chat-message')).toHaveCount(messageCount);
  expect(await page.evaluate(() => window.__intents.length)).toBe(beforeIntents);
});

test('rate-limit notice and unsent draft survive publish until edit or resend', async ({ page }) => {
  await mountChat(page);
  await page.evaluate(() => {
    window.__unlock();
    window.__onIntent = intent => {
      window.__intents.push(intent);
      if (intent.type === 'send-text') {
        window.__apply({ ...window.__state });
        window.__chat.notice('LIMIT');
        return false;
      }
      return true;
    };
  });
  await page.locator('#chat-text').fill('第六条的草稿');
  const sentCount = () => page.evaluate(() => window.__intents.filter(i => i.type === 'send-text').length);
  const before = await sentCount();
  await page.locator('#chat-send').click();
  await expect.poll(sentCount).toBe(before + 1);
  await expect(page.locator('#chat-text')).toHaveValue('第六条的草稿');
  await expect(page.locator('#chat-error')).toContainText('未发送');
  await expect(page.locator('#chat-error')).toContainText('超出频率或队列限制');

  // A controller publish or a later successful receive notice must not clear the draft warning.
  await page.evaluate(() => {
    window.__apply({ ...window.__state });
    window.__chat.notice('');
  });
  await expect(page.locator('#chat-text')).toHaveValue('第六条的草稿');
  await expect(page.locator('#chat-error')).toContainText('未发送');
  await page.waitForTimeout(100);
  expect(await sentCount()).toBe(before + 1);

  // Editing clears the old notice and keeps the edited draft.
  await page.locator('#chat-text').fill('修改后的草稿');
  await expect(page.locator('#chat-error')).toHaveText('');
  await expect(page.locator('#chat-text')).toHaveValue('修改后的草稿');

  // Resending while still limited restores the warning; a successful resend clears draft and warning.
  await page.locator('#chat-send').click();
  await expect.poll(sentCount).toBe(before + 2);
  await expect(page.locator('#chat-text')).toHaveValue('修改后的草稿');
  await expect(page.locator('#chat-error')).toContainText('未发送');
  await page.evaluate(() => {
    window.__onIntent = intent => { window.__intents.push(intent); return true; };
  });
  await page.locator('#chat-send').click();
  await expect.poll(sentCount).toBe(before + 3);
  await expect(page.locator('#chat-text')).toHaveValue('');
  await expect(page.locator('#chat-error')).toHaveText('');
  await page.waitForTimeout(100);
  expect(await sentCount()).toBe(before + 3);
});

test('nine-node tactical trace shows only reported branches and keeps unobserved relay blank', async ({ page }) => {
  await mountChat(page);
  await expect(page.locator('#chat-trace-test .chat-flow-node')).toHaveCount(9);
  for (const node of ['select', 'handshake', 'derive', 'verify', 'encrypt', 'relay', 'authenticate', 'deliver', 'block']) {
    await expect(page.locator(`[data-chat-node="${node}"]`)).toBeVisible();
  }
  await expect(page.locator('[data-chat-node="relay"] .node-state')).toHaveText('未观测');

  await page.evaluate(() => {
    const m = window.__model;
    window.__chat.setEvents([
      m.chatEvent({ alias: 'C1', node: 'select', source: 'client', result: 'tactics' }),
      m.chatEvent({ alias: 'C1', node: 'handshake', source: 'client', result: 'started' }),
      m.chatEvent({ alias: 'C1', node: 'derive', source: 'client', result: 'ready' }),
      m.chatEvent({ alias: 'C1', node: 'verify', source: 'client', result: 'verified' }),
      m.chatEvent({ alias: 'C1', node: 'encrypt', source: 'sender', result: 'written', direction: 'i2r', seq: 2 }),
      m.chatEvent({ alias: 'C1', node: 'authenticate', source: 'receiver', result: 'passed', direction: 'i2r', seq: 2 }),
      m.chatEvent({ alias: 'C1', node: 'deliver', source: 'receiver', result: 'delivered', direction: 'i2r', seq: 2 }),
      { alias: 'C1', node: 'encrypt', source: 'sender', result: 'written', direction: 'i2r', seq: 2, text: '不应出现', fingerprint: window.__FP },
    ]);
  });
  await expect(page.locator('[data-chat-node="select"] .node-state')).toHaveText('战术通讯');
  await expect(page.locator('[data-chat-node="verify"] .node-state')).toHaveText('已确认');
  await expect(page.locator('[data-chat-node="encrypt"] .node-state')).toHaveText('已写出');
  await expect(page.locator('[data-chat-node="deliver"] .node-state')).toHaveText('已交付');
  await expect(page.locator('[data-chat-node="relay"] .node-state')).toHaveText('未观测');
  await expect(page.locator('[data-chat-node="relay"]')).toHaveAttribute('data-state', 'idle');
  await expect(page.locator('[data-chat-node="block"] .node-state')).toHaveText('未发生');

  await page.locator('[data-chat-node="relay"]').click();
  await expect(page.locator('#chat-trace-text')).toContainText('不推断对端已读');
  await page.locator('[data-chat-node="verify"]').click();
  await expect(page.locator('#chat-trace-text')).toContainText('最近事件：client');
  const traceHtml = await page.locator('#chat-trace-test').innerHTML();
  expect(traceHtml).not.toContain('不应出现');
  expect(traceHtml).not.toContain(FP);

  await page.evaluate(() => {
    const m = window.__model;
    window.__chat.setEvents([
      m.chatEvent({ alias: 'C1', node: 'relay', source: 'server', result: 'queued', direction: 'i2r', seq: 2 }),
      m.chatEvent({ alias: 'C1', node: 'block', source: 'receiver', result: 'AUTH_FAILED', direction: 'i2r', seq: 2 }),
    ]);
  });
  await expect(page.locator('[data-chat-node="relay"] .node-state')).toHaveText('已排队');
  await expect(page.locator('[data-chat-node="block"]')).toHaveAttribute('data-state', 'rejected');
  await expect(page.locator('[data-chat-node="block"] .node-state')).toHaveText('认证失败');
  await page.locator('[data-chat-node="block"]').click();
  await expect(page.locator('#chat-trace-text')).toContainText('认证失败');
  await expect(page.locator('[data-chat-node="deliver"] .node-state')).toHaveText('未发生');
});

test('narrow viewport keeps chat usable, collapsible, keyboard-friendly and free of local storage', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountChat(page);
  await page.evaluate(() => window.__unlock());

  const mountBox = await page.locator('#chat-test-mount').boundingBox();
  expect(mountBox.x).toBeGreaterThanOrEqual(0);
  expect(mountBox.x + mountBox.width).toBeLessThanOrEqual(390.5);
  await page.locator('#chat-send').scrollIntoViewIfNeeded();
  const sendBox = await page.locator('#chat-send').boundingBox();
  expect(sendBox.x).toBeGreaterThanOrEqual(0);
  expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(390.5);
  expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(844);
  const overflow = await page.evaluate(() => {
    const el = document.querySelector('#chat-test-mount');
    return { scroll: el.scrollWidth, client: el.clientWidth };
  });
  expect(overflow.scroll).toBeLessThanOrEqual(overflow.client + 1);

  await page.locator('#chat-mark-focus').click();
  await expect.poll(() => page.evaluate(() => window.__intents.at(-1))).toEqual({ type: 'send-marker', mark: 'focus' });
  await expect(page.locator('.card.selected')).toHaveCount(0);

  await page.locator('#chat-collapse').click();
  await expect(page.locator('#chat-body')).toBeHidden();
  await expect(page.locator('#chat-collapse')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#chat-collapse')).toHaveAttribute('aria-label', '展开聊天');
  await page.locator('#chat-collapse').click();
  await expect(page.locator('#chat-body')).toBeVisible();
  await expect(page.locator('#chat-collapse')).toHaveAttribute('aria-expanded', 'true');

  await page.locator('#chat-text').focus();
  await page.keyboard.type('键盘输入');
  await expect(page.locator('#chat-counter')).toHaveText('12 / 512 字节');
  const before = await page.evaluate(() => window.__intents.length);
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => window.__intents.length)).toBe(before + 1);
  await expect.poll(() => page.evaluate(() => window.__intents.at(-1))).toEqual({ type: 'send-text', text: '键盘输入' });
  await expect(page.locator('#chat-text')).toHaveValue('');
  await expect(page.locator('#chat-text')).toBeFocused();

  await page.keyboard.type('换行');
  await page.keyboard.press('Shift+Enter');
  expect(await page.evaluate(() => window.__intents.length)).toBe(before + 1);

  const storage = await page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }));
  expect(storage.local).toEqual([]);
  expect(storage.session).toEqual([]);
  const html = await page.content();
  expect(html).not.toContain(FP);
});

test('own written message focuses node 05 unless guide, pause or replay is preserving context', async ({ page }) => {
  await mountChat(page);
  await page.evaluate(() => {
    window.__unlock();
    const m = window.__model;
    window.__baseEvents = [
      m.chatEvent({ alias: 'C1', node: 'select', source: 'client', result: 'tactics' }),
      m.chatEvent({ alias: 'C1', node: 'handshake', source: 'client', result: 'started' }),
      m.chatEvent({ alias: 'C1', node: 'derive', source: 'client', result: 'ready' }),
      m.chatEvent({ alias: 'C1', node: 'verify', source: 'client', result: 'verified' }),
    ];
    window.__chat.setEvents(window.__baseEvents);
  });
  const focalStep = page.locator('#chat-focal-step');
  const addOutgoingWrite = seq => page.evaluate(seq => {
    const m = window.__model;
    window.__chat.setEvents([
      ...window.__chat.getEvents(),
      m.chatEvent({ alias: 'C1', node: 'encrypt', source: 'sender', result: 'written', direction: 'i2r', seq }),
    ]);
  }, seq);

  // Reading node 02 on the play tab must not be hijacked by an unrelated event.
  await page.locator('#chat-trace-test [data-chat-node="handshake"]').click();
  await expect(focalStep).toHaveText('02');
  await page.locator('[data-flow-tab="play"]').click();
  await expect(page.locator('[data-flow-tab="play"]')).toHaveAttribute('aria-selected', 'true');

  // Sealing alone is not a local write; the first written event focuses node 05.
  await page.evaluate(() => {
    const m = window.__model;
    window.__chat.setEvents([...window.__chat.getEvents(), m.chatEvent({ alias: 'C1', node: 'encrypt', source: 'sender', result: 'sealed', direction: 'i2r', seq: 2 })]);
  });
  await expect(focalStep).toHaveText('02');
  await addOutgoingWrite(2);
  await expect(focalStep).toHaveText('05');
  await expect(page.locator('#chat-focal-title')).toHaveText('混合加密原理');
  await expect(page.locator('#chat-trace-test [data-chat-node="encrypt"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-flow-tab="chat"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#summary-send')).toHaveText('本机已写出');

  // Peer incoming events do not trigger the sending focus.
  await page.locator('#chat-trace-test [data-chat-node="handshake"]').click();
  await page.locator('[data-flow-tab="play"]').click();
  await page.evaluate(() => {
    const m = window.__model;
    window.__chat.setEvents([
      ...window.__chat.getEvents(),
      m.chatEvent({ alias: 'C2', node: 'authenticate', source: 'receiver', result: 'passed', direction: 'r2i', seq: 2 }),
      m.chatEvent({ alias: 'C2', node: 'deliver', source: 'receiver', result: 'delivered', direction: 'r2i', seq: 2 }),
    ]);
  });
  await expect(focalStep).toHaveText('02');
  await expect(page.locator('#chat-trace-test [data-chat-node="handshake"]')).toHaveAttribute('aria-pressed', 'true');

  // An open guide keeps the reading context until it is closed.
  await page.locator('[data-guide="hybrid"]').click();
  await expect(page.locator('#guide-overlay')).toBeVisible();
  await page.evaluate(() => {
    const m = window.__model;
    window.__chat.setEvents([
      ...window.__chat.getEvents(),
      m.chatEvent({ alias: 'C1', node: 'encrypt', source: 'sender', result: 'written', direction: 'i2r', seq: 3 }),
    ]);
  });
  await expect(page.locator('#guide-overlay')).toBeVisible();
  await page.locator('#guide-back').click();
  await expect(page.locator('#guide-overlay')).toBeHidden();
  await expect(focalStep).toHaveText('02');
  await expect(page.locator('#chat-trace-test [data-chat-node="handshake"]')).toHaveAttribute('aria-pressed', 'true');

  // Paused reading preserves node 02, including after resuming.
  await page.locator('#pause-animation').click();
  await expect(page.locator('#pause-animation')).toHaveAttribute('aria-label', '继续动画');
  await addOutgoingWrite(4);
  await expect(focalStep).toHaveText('02');
  await page.locator('#pause-animation').click();
  await expect(focalStep).toHaveText('02');

  // Replay keeps the manual selection and never turns a historical event into a new send focus.
  await page.evaluate(() => {
    const m = window.__model;
    document.querySelector('#replay-animation').click();
    window.__chat.setEvents([
      ...window.__chat.getEvents(),
      m.chatEvent({ alias: 'C1', node: 'encrypt', source: 'sender', result: 'written', direction: 'i2r', seq: 5 }),
    ]);
  });
  await expect(focalStep).toHaveText('02');
  expect(await page.evaluate(() => window.__intents.length)).toBe(0);
});