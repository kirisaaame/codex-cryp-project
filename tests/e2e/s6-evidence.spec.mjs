import { test, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { playOne } from './actions.mjs';

// S6-04 / S6-07 page-side evidence. Runs against the Node dev room (real page code,
// real room rulings); the QUIC same-room screenshots are taken by A on the Rust room
// using the same observation points documented in docs/progress/D-02-S6页面证据与观测口径.md.
// 日常运行只写被忽略的 artifacts/；文档截图由人工从该目录挑选后放入 docs/assets/s6/，测试不改写任何已跟踪文件。
const SHOTS = 'artifacts/d-s6-page-evidence/shots';
const RECORDS = 'artifacts/d-s6-page-evidence';
// 手牌列表与房间 / 连接 / 轨迹编号不进截图：遮挡框用与页面背景相近的纯色（同 A-13 的脱敏截图做法）。
const MASK = ['#hand', '#room-code-label', '#connection-trace-id', '#trace-id'];
const MASK_COLOR = '#29353b';

async function shot(page, name) {
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true, maskColor: MASK_COLOR, mask: MASK.map(selector => page.locator(selector)) });
}

function track(page) {
  const sent = [], received = [];
  page.on('websocket', socket => {
    socket.on('framesent', frame => { try { sent.push(JSON.parse(frame.payload)); } catch {} });
    socket.on('framereceived', frame => { try { received.push(JSON.parse(frame.payload)); } catch {} });
  });
  return { sent, received };
}

async function appState(page) {
  return page.evaluate(async () => {
    const { state } = await import('/game/view.mjs');
    return { selected: state.selected, target: state.target, botPlayerId: state.botPlayerId, connected: state.connected, snapshot: state.snapshot };
  });
}

async function publicView(page) {
  return page.evaluate(async () => {
    const { state } = await import('/game/view.mjs');
    const s = state.snapshot;
    return { ...s, viewer_player_id: null, self_hand: null };
  });
}

async function record(name, data) {
  await mkdir(RECORDS, { recursive: true });
  await writeFile(`${RECORDS}/${name}.json`, JSON.stringify(data, null, 2));
}

test('S6-04 page: cancel and unavailable targets send nothing; one legal play commits once and both views match', async ({ page, context }) => {
  const hostFrames = track(page);
  await page.goto('/');
  await page.locator('#room-button').click();
  await page.locator('#player-name').fill('玩家甲');
  await page.locator('#room-form button[type=submit]').click();
  await expect(page.locator('#phase-pill')).toHaveText('等待准备');

  const popupPromise = context.waitForEvent('page');
  await page.locator('#invite-peer').click();
  const peer = await popupPromise; const peerFrames = track(peer);
  await peer.waitForLoadState();
  await expect(peer.locator('#room-dialog')).toBeVisible();
  await peer.locator('#player-name').fill('玩家乙');
  await peer.locator('#room-form button[type=submit]').click();
  await expect(peer.locator('#phase-pill')).toHaveText('等待准备');
  await page.locator('#ready-player').click(); await peer.locator('#ready-player').click();
  await expect(page.locator('#start-battle')).toBeEnabled();
  await page.locator('#start-battle').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(peer.locator('#phase-pill')).toHaveText('玩家行动');

  const revBefore = Number((await page.locator('#revision-label').innerText()).match(/REV (\d+)/)[1]);
  const hostStart = await appState(page), peerStart = await appState(peer);
  const hostHand = hostStart.snapshot.self_hand.map(c => c.card_instance_id);
  const peerHand = peerStart.snapshot.self_hand.map(c => c.card_instance_id);
  expect(hostHand.length).toBeGreaterThan(0); expect(peerHand.length).toBeGreaterThan(0);
  expect(hostHand.filter(id => peerHand.includes(id))).toEqual([]);
  // Snapshot only carries the viewer's own hand; no player entry exposes a hand list.
  for (const s of [hostStart.snapshot, peerStart.snapshot]) {
    expect(s.players.every(p => !('hand' in p) && !('self_hand' in p))).toBe(true);
  }
  const leakedCards = peerHand.filter(id => JSON.stringify(hostStart.snapshot).includes(id)).length
    + hostHand.filter(id => JSON.stringify(peerStart.snapshot).includes(id)).length;
  expect(leakedCards).toBe(0);

  const playSends = () => hostFrames.sent.filter(m => m.type === 'PlayCard').length;

  // 1) Select an attack card: the UI fixes the only legal target to the enemy.
  const attack = page.locator('.card.attack:not([disabled])').first();
  await attack.click();
  await expect(page.locator('#selection-bar')).toBeVisible();
  let st = await appState(page);
  expect(st.target).toEqual({ kind: 'enemy', entity_id: st.snapshot.enemy.entity_id });
  await expect(page.locator('#enemy-target')).toHaveClass(/chosen-target/);
  await expect(page.locator('#confirm-card')).toBeEnabled();

  // 2) Cancel: selection cleared, no command sent, revision unchanged.
  await page.locator('#cancel-card').click();
  await expect(page.locator('#selection-bar')).toBeHidden();
  st = await appState(page);
  expect(st.selected).toBeNull(); expect(st.target).toBeNull();
  expect(playSends()).toBe(0);
  await expect(page.locator('#revision-label')).toContainText(`REV ${revBefore}`);
  await expect(page.locator('#trace-status')).toHaveText('等待玩家操作');

  // 3) Unavailable targets: self / peer are not targetable for an attack card; clicking them changes nothing.
  await attack.click();
  for (const id of ['self-target', 'peer-target']) {
    await expect(page.locator(`#${id}`)).not.toHaveClass(/targetable/);
    await page.locator(`#${id}`).click();
    const after = await appState(page);
    expect(after.target).toEqual({ kind: 'enemy', entity_id: after.snapshot.enemy.entity_id });
    await expect(page.locator(`#${id}`)).not.toHaveClass(/chosen-target/);
    await expect(page.locator('#enemy-target')).toHaveClass(/chosen-target/);
  }
  await expect(page.locator('#enemy-target')).toHaveClass(/targetable/);
  expect(playSends()).toBe(0);
  await shot(page, 's6-04-unavailable-target');

  // 4) Heal card: enemy is not targetable; confirming without a target is blocked.
  const heal = page.locator('.card.heal:not([disabled])').first();
  if (await heal.count()) {
    await heal.click();
    await expect(page.locator('#enemy-target')).not.toHaveClass(/targetable/);
    await expect(page.locator('#self-target')).toHaveClass(/targetable/);
    await page.locator('#enemy-target').click();
    st = await appState(page);
    expect(st.target).toBeNull();
    await expect(page.locator('#confirm-card')).toBeDisabled();
    await page.locator('#cancel-card').click();
    expect(playSends()).toBe(0);
  }

  // 5) One legal play: one PlayCard write, one peer push, both public views equal, revision +1.
  await attack.click();
  await expect(page.locator('#confirm-card')).toBeEnabled();
  await page.locator('#confirm-card').click();
  await expect(page.locator('#revision-label')).toContainText(`REV ${revBefore + 1}`);
  await expect(peer.locator('#revision-label')).toContainText(`REV ${revBefore + 1}`);
  expect(playSends()).toBe(1);
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  const peerPushes = peerFrames.received.filter(m => m.type === 'StateUpdate' && m.payload?.snapshot?.revision === revBefore + 1);
  expect(peerPushes).toHaveLength(1);
  expect(await publicView(page)).toEqual(await publicView(peer));
  const hostAfter = await appState(page), peerAfter = await appState(peer);
  for (const id of peerAfter.snapshot.self_hand.map(c => c.card_instance_id)) expect(JSON.stringify(hostAfter.snapshot).includes(id)).toBe(false);
  for (const id of hostAfter.snapshot.self_hand.map(c => c.card_instance_id)) expect(JSON.stringify(peerAfter.snapshot).includes(id)).toBe(false);
  await shot(page, 's6-04-legal-play');

  // 6) Ended player: cards and end-turn disabled; the other side can still act and advance the round.
  await page.locator('#end-turn').click();
  await expect(page.locator('#self-turn')).toHaveText('已结束回合');
  expect(await page.locator('[data-card]:not([disabled])').count()).toBe(0);
  await expect(page.locator('#end-turn')).toBeDisabled();

  const enemyHpBefore = await page.locator('#enemy-hp-label').innerText();
  const peerAttack = peer.locator('.card.attack:not([disabled])').first();
  await peerAttack.click();
  await peer.locator('#confirm-card').click();
  await expect.poll(async () => page.locator('#enemy-hp-label').innerText()).not.toBe(enemyHpBefore);
  await expect(page.locator('#enemy-hp-label')).toHaveText(await peer.locator('#enemy-hp-label').innerText());
  await peer.locator('#end-turn').click();
  await expect(page.locator('#round-label')).toContainText('第 2 回合');
  await expect(peer.locator('#round-label')).toContainText('第 2 回合');

  // After the round advances the player can act again: one more legal play succeeds.
  const sendsBeforeRound = playSends();
  await expect(page.locator('.card.attack:not([disabled])').first()).toBeEnabled();
  await page.locator('.card.attack:not([disabled])').first().click();
  await page.locator('#confirm-card').click();
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  expect(playSends()).toBe(sendsBeforeRound + 1);

  await record('s6-04-page', {
    mode: 'dev-ws-control', revisionBefore: revBefore, revisionAfterLegalPlay: revBefore + 1,
    cancelledSends: 0, playSendsAfterCancelAndRetarget: 0, playSendsAfterLegalPlay: 1,
    peerUpdates: peerPushes.length, publicViewsMatch: true, leakedCards,
    afterEndTurnEnabledCards: 0, recoveredPlayAfterRound: true,
  });
});

test('S6-07 page: same-name human and AI are told apart by bot_player_id, AI acts only on the server, exit returns to idle', async ({ page }) => {
  const frames = track(page);
  await page.goto('/');
  await page.locator('#room-button').click();
  await page.locator('#player-name').fill('回声 · AI 队友');
  await page.locator('#room-dialog [data-close="room-dialog"]').first().click();
  await page.locator('#quick-start').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(page.locator('#self-name')).toContainText('回声 · AI 队友');
  await expect(page.locator('#peer-name')).toContainText('回声 · AI 队友');
  await expect(page.locator('#peer-name')).toContainText('SERVER BOT');

  const ids = await page.evaluate(async () => {
    const { state } = await import('/game/view.mjs'); const s = state.snapshot;
    return { botPlayerId: state.botPlayerId, viewer: s.viewer_player_id, players: s.players.map(p => ({ id: p.player_id, name: p.display_name })) };
  });
  const bot = ids.players.find(p => p.id === ids.botPlayerId), human = ids.players.find(p => p.id === ids.viewer);
  expect(ids.players).toHaveLength(2);
  expect(ids.players.every(p => p.name === '回声 · AI 队友')).toBe(true);
  expect(bot.id).not.toBe(human.id);
  expect(bot.id).toBe(ids.players.find(p => p.id !== ids.viewer).id);
  await shot(page, 's6-07-same-name-ai');

  // The human ends the turn: the page writes one EndTurn and no PlayCard; the AI acts by room ruling.
  const sendsBefore = frames.sent.length;
  await page.locator('#end-turn').click();
  await expect(page.locator('#round-label')).toContainText('第 2 回合');
  const afterTurn = frames.sent.slice(sendsBefore).map(m => m.type);
  expect(afterTurn).toContain('EndTurn');
  expect(afterTurn.filter(type => type === 'PlayCard')).toHaveLength(0);
  const ai = await page.evaluate(async () => {
    const { state } = await import('/game/view.mjs'); const s = state.snapshot;
    return { bot: state.botPlayerId, log: s.public_log };
  });
  const aiPlays = ai.log.filter(e => e.kind === 'card_played' && e.actor_id === ai.bot);
  expect(aiPlays.length).toBeGreaterThan(0);
  const aiEnd = ai.log.filter(e => e.kind === 'end_turn' && e.actor_id === ai.bot);
  expect(aiEnd.length).toBeGreaterThan(0);

  // Play to victory with the server ruling every action, then restart.
  for (let i = 0; i < 55; i++) {
    const phase = await page.locator('#phase-pill').innerText(); if (phase === '战斗胜利' || phase === '战斗失败') break;
    if (await playOne(page)) continue;
    const round = await page.locator('#round-label').innerText(); await page.locator('#end-turn').click();
    await page.waitForFunction(previous => document.querySelector('#round-label').textContent !== previous || ['战斗胜利', '战斗失败'].includes(document.querySelector('#phase-pill').textContent), round);
  }
  await expect(page.locator('#phase-pill')).toHaveText('战斗胜利');
  await shot(page, 's6-07-victory');
  await page.locator('#restart-battle').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(page.locator('#enemy-hp-label')).toHaveText('60 / 60');
  await expect(page.locator('#peer-name')).toContainText('SERVER BOT');

  // Exit: leave the room and return to idle with no snapshot; the record carries the last AI push.
  const lastAiRevision = await page.evaluate(async () => { const { state } = await import('/game/view.mjs'); return state.snapshot.revision; });
  const exitAt = new Date().toISOString();
  await page.locator('#leave-game').click();
  await page.locator('#confirm-leave').click();
  await expect.poll(async () => (await appState(page)).snapshot).toBeNull();
  const st = await appState(page);
  expect(st.connected).toBe(false);

  await record('s6-07-page', {
    mode: 'dev-ws-control', scenario: 'normal', sameName: true, botPlayerId: ids.botPlayerId, viewerPlayerId: ids.viewer,
    players: ids.players, botPlaysInRound: aiPlays.length, botEndTurns: aiEnd.length,
    humanPlayCardsDuringAiTurn: afterTurn.filter(type => type === 'PlayCard').length,
    victory: true, restarted: true, revisionBeforeExit: lastAiRevision, exitAt,
  });
});