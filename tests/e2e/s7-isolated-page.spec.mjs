import { test, expect } from '@playwright/test';

const RUN = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';

async function endpoint(page, experiment) {
  await page.route('**/transport/endpoint.mjs', route => route.fulfill({
    status: 200,
    contentType: 'text/javascript',
    body: `export const endpoint = 'https://localhost:4433/game';\nexport const experiment = Object.freeze(${JSON.stringify(experiment)});`,
  }));
}

test('isolated normal page keeps the direct room flow and shows its own scenario label', async ({ page }) => {
  await endpoint(page, { scenario: 'normal', experiment_run_id: null, room_id: null });
  await page.goto('/');
  await expect(page.locator('#experiment-badge')).toHaveText('独立对照 · 普通房间');
  await expect(page.locator('#experiment-strip')).toBeHidden();
  await page.locator('#room-button').click();
  await page.locator('#player-name').fill('甲');
  await page.locator('#room-form button[type=submit]').click();
  await expect(page.locator('#phase-pill')).toHaveText('等待准备');
  await expect(page.locator('#experiment-badge')).toHaveText('独立对照 · 普通房间');
});

test('fixed duplicate page pins the scenario, room dialog and blocks mismatched HelloAck before JoinRoom', async ({ page }) => {
  const sent = [];
  page.on('websocket', socket => socket.on('framesent', frame => sent.push(JSON.parse(frame.payload).type)));
  await endpoint(page, { scenario: 'duplicate_request', experiment_run_id: RUN, room_id: ROOM });
  await page.goto('/');
  await expect(page.locator('#experiment-badge')).toHaveText('独立实验 · 重复请求 · RUN 11111111');
  await expect(page.locator('#experiment-strip')).toContainText('固定房间 22222222');
  await expect(page.locator('#quick-start')).toContainText('加入实验房间');

  await page.locator('[data-scene="normal"]').click();
  await expect(page.locator('#notice-text')).toContainText('不能在本页切换场景');
  await expect(page.locator('#scene-dialog')).not.toBeVisible();

  await page.locator('#room-button').click();
  await expect(page.locator('#room-dialog')).toBeVisible();
  await expect(page.locator('#room-dialog .segmented')).toBeHidden();
  await expect(page.locator('#room-id-field')).toBeHidden();
  await expect(page.locator('#room-id-input')).toHaveValue(ROOM);
  await expect(page.locator('#room-dialog-copy')).toContainText('固定实验房间 22222222');
  await page.locator('#player-name').fill('甲');
  await page.locator('#room-form button[type=submit]').click();
  await expect(page.locator('#notice-text')).toContainText('独立实验身份不匹配');
  expect(sent[0]).toBe('Hello');
  expect(sent).not.toContain('JoinRoom');
  expect(sent).not.toContain('QuickStart');
  await expect(page.locator('#phase-pill')).toHaveText('等待加入实验');
  await expect(page.locator('#experiment-badge')).toHaveText('独立实验 · 重复请求 · RUN 11111111');
});

test('fixed experiment sends JoinRoom with the frozen room and run id only after matching HelloAck', async ({ page }) => {
  const client = [];
  await endpoint(page, { scenario: 'duplicate_request', experiment_run_id: RUN, room_id: ROOM });
  await page.routeWebSocket('**/socket', ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => {
      client.push(JSON.parse(message));
      server.send(message);
    });
    server.onMessage(message => {
      const parsed = JSON.parse(message);
      if (parsed.type === 'HelloAck') {
        parsed.payload.scenario = 'duplicate_request';
        parsed.payload.experiment_run_id = RUN;
        ws.send(JSON.stringify(parsed));
      } else ws.send(message);
    });
  });
  await page.goto('/');
  await page.locator('#room-button').click();
  await page.locator('#player-name').fill('甲');
  await page.locator('#room-form button[type=submit]').click();
  await expect(page.locator('#notice-text')).toContainText('实验标识不匹配');
  const join = client.find(message => message.type === 'JoinRoom');
  expect(join).toBeTruthy();
  expect(join.payload).toEqual({ mode: 'join', target_room_id: ROOM, display_name: '甲', experiment_run_id: RUN });
  expect(client.some(message => message.type === 'QuickStart')).toBe(false);
});

test('isolated certificate page is read-only and stops on a non-matching HelloAck before QuickStart', async ({ page }) => {
  const sent = [];
  page.on('websocket', socket => socket.on('framesent', frame => sent.push(JSON.parse(frame.payload).type)));
  await endpoint(page, { scenario: 'cert_untrusted', experiment_run_id: null, room_id: null });
  await page.goto('/');
  await expect(page.locator('#experiment-badge')).toHaveText('独立证书实验 · 证书不受信任');
  await expect(page.locator('#experiment-strip')).toContainText('独立证书实验 · 证书不受信任');
  await expect(page.locator('#experiment-strip')).toContainText('不判定具体证书原因');
  await expect(page.locator('#run-certificate')).toHaveCount(0);
  await expect(page.locator('#copy-room')).toBeDisabled();
  await page.locator('#quick-start').click();
  await expect(page.locator('#notice-text')).toContainText('独立实验身份不匹配');
  expect(sent[0]).toBe('Hello');
  expect(sent).not.toContain('QuickStart');
  expect(sent).not.toContain('JoinRoom');
  expect(sent).not.toContain('CertificateProbe');
  await expect(page.locator('#experiment-badge')).toHaveText('独立证书实验 · 证书不受信任');
});

test('fixed forged page keeps its fields and fixed-room entry visible', async ({ page }) => {
  await endpoint(page, { scenario: 'forged_value', experiment_run_id: RUN, room_id: ROOM });
  await page.goto('/');
  await expect(page.locator('#experiment-badge')).toHaveText('独立实验 · 数值伪造 · RUN 11111111');
  await expect(page.locator('#experiment-strip')).toContainText('固定房间 22222222');
  await expect(page.locator('#forged-field')).toBeVisible();
  await expect(page.locator('#run-forged')).toBeDisabled();
  await page.locator('#quick-start').click();
  await expect(page.locator('#room-dialog')).toBeVisible();
  await expect(page.locator('#room-id-input')).toHaveValue(ROOM);
  await expect(page.locator('#room-dialog .segmented')).toBeHidden();
});

test('ordinary page explains impact before confirming a scene switch and keeps the old game on cancel', async ({ page }) => {
  await page.goto('/');
  await page.locator('#quick-start').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await page.locator('[data-scene="duplicate_request"]').click();
  await expect(page.locator('#scene-dialog')).toBeVisible();
  await expect(page.locator('#scene-dialog')).toContainText('当前游戏连接会断开，进行中的战斗会中止');
  await page.locator('#scene-dialog .dialog-actions [data-close="scene-dialog"]').click();
  await expect(page.locator('#scene-dialog')).not.toBeVisible();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(page.locator('#scene-title')).toContainText('并肩，击败训练守卫');
  await page.locator('[data-scene="duplicate_request"]').click();
  await page.locator('#start-scene').click();
  await expect(page.locator('#experiment-strip')).toContainText('业务幂等实验');
  await expect(page.locator('#page-title')).toContainText('重复请求实验');
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
});