import { test, expect } from '@playwright/test';

async function playOne(page) {
  const attacks = page.locator('.card.attack:not([disabled])'), guards = page.locator('.card.guard:not([disabled])'), heals = page.locator('.card.heal:not([disabled])');
  const card = await attacks.count() ? attacks.first() : await guards.count() ? guards.first() : heals.first();
  if (!await card.count()) return false;
  const cost = Number(await card.locator('.card-cost').innerText()), energy = Number(await page.locator('#energy-value').innerText());
  const healing = await card.evaluate(e => e.classList.contains('heal'));
  await card.click(); if (healing) await page.locator('#self-target').click();
  await page.locator('#confirm-card').click(); await expect(page.locator('#energy-value')).toHaveText(String(energy - cost)); return true;
}
async function scene(page, name) {
  await page.locator(`[data-scene="${name}"]`).click(); await page.locator('#start-scene').click();
  if (name !== 'cert') await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
}
test('AI cooperative battle reaches victory and restarts without browser errors', async ({ page }) => {
  const errors = []; page.on('pageerror', e => errors.push(e.message)); await page.goto('/');
  await page.locator('#quick-start').click(); await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  for (let i = 0; i < 55; i++) {
    const phase = await page.locator('#phase-pill').innerText(); if (phase === '战斗胜利' || phase === '战斗失败') break;
    if (await playOne(page)) continue;
    const round = await page.locator('#round-label').innerText(); await page.locator('#end-turn').click();
    await page.waitForFunction(previous => document.querySelector('#round-label').textContent !== previous || ['战斗胜利', '战斗失败'].includes(document.querySelector('#phase-pill').textContent), round);
  }
  await expect(page.locator('#phase-pill')).toHaveText('战斗胜利'); await expect(page.locator('#enemy-hp-label')).toHaveText('0 / 60');
  await page.screenshot({ path: 'artifacts/screenshots/victory.png', fullPage: true });
  await page.locator('#restart-battle').click(); await expect(page.locator('#phase-pill')).toHaveText('玩家行动'); await expect(page.locator('#enemy-hp-label')).toHaveText('60 / 60'); expect(errors).toEqual([]);
});
test('late QuickStart receipt keeps the real game connected and playable', async ({ page }) => {
  let release, connections = 0;
  const pushes = [];
  const held = new Promise(resolve => { release = resolve; });
  await page.routeWebSocket('**/socket', socket => {
    connections++;
    const server = socket.connectToServer();
    server.onMessage(async data => {
      const message = JSON.parse(data);
      if (message.type === 'ControlResult') await held;
      else if (message.type !== 'HelloAck') pushes.push([message.type, message.command_id]);
      socket.send(data);
    });
  });
  await page.goto('/');
  await page.locator('#quick-start').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(page.locator('#notice-text')).toHaveText('请求确认超时。', { timeout: 10000 });
  expect(pushes.length).toBeGreaterThan(0);
  for (const push of pushes) expect(push).toEqual(['StateUpdate', null]);
  release();
  await expect(page.locator('#peer-name')).toContainText('SERVER BOT');
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  expect(await playOne(page)).toBe(true);
  expect(connections).toBe(1);
});
test('two browser windows join, ready and synchronize; closing peer aborts battle', async ({ page, context }) => {
  await page.goto('/'); await page.locator('#room-button').click(); await page.locator('#player-name').fill('玩家甲');
  await page.locator('#room-form button[type=submit]').click(); await expect(page.locator('#phase-pill')).toHaveText('等待准备');
  const popupPromise = context.waitForEvent('page'); await page.locator('#invite-peer').click(); const peer = await popupPromise; await peer.waitForLoadState();
  await expect(peer.locator('#room-dialog')).toBeVisible(); await peer.locator('#room-form button[type=submit]').click();
  await page.locator('#ready-player').click(); await peer.locator('#ready-player').click(); await expect(page.locator('#start-battle')).toBeEnabled(); await page.locator('#start-battle').click();
  await expect(peer.locator('#phase-pill')).toHaveText('玩家行动');
  const own = await page.locator('[data-card]').evaluateAll(els => els.map(e => e.dataset.card)), theirs = await peer.locator('[data-card]').evaluateAll(els => els.map(e => e.dataset.card));
  expect(theirs.some(id => own.includes(id))).toBe(false); await playOne(page);
  await expect(peer.locator('#enemy-hp-label')).toHaveText(await page.locator('#enemy-hp-label').innerText());
  await peer.close(); await expect(page.locator('#phase-pill')).toHaveText('战斗中止');
});
test('duplicate experiment returns original verdict with unchanged revision and energy', async ({ page }) => {
  await page.goto('/'); await scene(page, 'duplicate_request'); await playOne(page); await expect(page.locator('#run-duplicate')).toBeEnabled();
  const revision = await page.locator('#revision-label').innerText(), energy = await page.locator('#energy-value').innerText(), hp = await page.locator('#enemy-hp-label').innerText();
  await page.locator('#run-duplicate').click(); await expect(page.locator('#trace-status')).toHaveText('重复请求已拦截');
  await expect(page.locator('#energy-value')).toHaveText(energy); await expect(page.locator('#enemy-hp-label')).toHaveText(hp); await expect(page.locator('#revision-label')).toHaveText(revision);
  await page.screenshot({ path: 'artifacts/screenshots/duplicate-experiment.png', fullPage: true });
});

test('pausing and replaying the trace never resends the command or changes the battle', async ({ page }) => {
  const sent = [];
  page.on('websocket', socket => socket.on('framesent', frame => sent.push(JSON.parse(frame.payload).type)));
  await page.goto('/');
  await page.locator('#quick-start').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await playOne(page);
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  expect(sent.filter(type => type === 'PlayCard')).toHaveLength(1);
  const before = [...sent];
  const revision = await page.locator('#revision-label').innerText();
  await page.locator('#pause-animation').click();
  await expect(page.locator('#pause-animation')).toHaveAttribute('aria-label', '继续动画');
  await page.locator('#flow-nodes [data-node="dedup"]').click();
  await expect(page.locator('#node-explanation')).toContainText('不重复计算');
  await page.locator('#animation-speed').selectOption('4');
  await page.locator('#replay-animation').click();
  await expect(page.locator('#flow-nodes [data-node="receipt"]')).toHaveClass(/passed/);
  await expect(page.locator('#revision-label')).toHaveText(revision);
  expect(sent).toEqual(before);
});
test('forged damage, energy and hp are rejected by actual server without state changes', async ({ page }) => {
  await page.goto('/'); await scene(page, 'forged_value'); const revision = await page.locator('#revision-label').innerText();
  for (const key of ['damage', 'energy', 'hp']) {
    await page.locator('#forged-field').selectOption(key); await page.locator('#run-forged').click();
    await expect(page.locator('#trace-status')).toHaveText('请求已拒绝'); await expect(page.locator('#run-forged')).toBeEnabled();
    await expect(page.locator('#revision-label')).toHaveText(revision); await expect(page.locator('#energy-value')).toHaveText('3'); await expect(page.locator('#enemy-hp-label')).toHaveText('60 / 60');
  }
});
test('certificate scene performs both real TLS failure cases without joining a room', async ({ page }) => {
  await page.goto('/'); await scene(page, 'cert');
  await expect(page.locator('#experiment-strip')).toContainText('DEPTH_ZERO_SELF_SIGNED_CERT'); await expect(page.locator('#copy-room')).toBeDisabled();
  await page.locator('#certificate-case').selectOption('hostname'); await page.locator('#run-certificate').click();
  await expect(page.locator('#experiment-strip')).toContainText('ERR_TLS_CERT_ALTNAME_INVALID'); await expect(page.locator('#trace-status')).toHaveText('证书验证已拒绝');
});
test('settings support preview cancel, persistence and restoring defaults', async ({ page }) => {
  await page.goto('/'); await page.locator('#open-settings').click(); await page.locator('#scale-input').focus(); await page.locator('#scale-input').press('ArrowRight');
  await page.locator('[data-close=settings-dialog]').last().click(); expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--ui-scale'))).toBe('1');
  await page.locator('#open-settings').click(); await page.locator('#scale-input').focus(); await page.locator('#scale-input').press('ArrowRight');
  await page.locator('#sound-input').uncheck(); await page.locator('#settings-form button[type=submit]').click(); await page.reload();
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--ui-scale'))).toBe('1.05');
  await page.locator('#open-settings').click(); await expect(page.locator('#sound-input')).not.toBeChecked(); await page.locator('#restore-settings').click(); await page.locator('#settings-form button[type=submit]').click();
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--ui-scale'))).toBe('1');
});
test('mobile game keeps the central actions usable and opens both drawers', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/'); await page.locator('#quick-start').click(); await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('[data-toggle=flow]').click(); await expect(page.locator('#flow-panel')).toBeVisible(); await page.locator('[data-toggle=flow]').click();
  await page.locator('[data-toggle=scenes]').click(); await expect(page.locator('#scenes-panel')).toBeVisible(); await page.locator('[data-toggle=scenes]').click();
  await playOne(page); await page.screenshot({ path: 'artifacts/screenshots/mobile.png', fullPage: true });
});
