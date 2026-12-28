import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { playOne } from './actions.mjs';

// D-side lifecycle checks requested on Issue #14 after PR #16 merged:
// room closed -> closed summary; reconnect on the same page -> fresh connection summary
// and empty play history; cancel/confirm leave; second-game window close timing.
// Runs on the Node dev room (real page code, real room rulings). The QUIC room's
// server_shutdown frames are produced and recorded by A/B with the same page events.
const connSnapshot = page => page.evaluate(async () => (await import('/visualization/connection.mjs')).connectionSnapshot());
const appState = page => page.evaluate(async () => {
  const { state } = await import('/game/view.mjs');
  return { connected: state.connected, busy: state.busy, snapshot: state.snapshot, botPlayerId: state.botPlayerId };
});
async function exported(page) {
  const download = page.waitForEvent('download');
  await page.click('#export-events');
  return JSON.parse(await readFile(await (await download).path(), 'utf8'));
}
function track(page) {
  const sent = [], received = [];
  page.on('websocket', socket => {
    socket.on('framesent', frame => { try { sent.push(JSON.parse(frame.payload)); } catch {} });
    socket.on('framereceived', frame => { try { received.push(JSON.parse(frame.payload)); } catch {} });
  });
  return { sent, received };
}
async function submitRoom(page, { mode, name, room }) {
  await expect(page.locator('#room-dialog')).toBeVisible();
  if (name) await page.locator('#player-name').fill(name);
  if (mode === 'join') {
    await page.locator('#room-form input[name=mode][value=join]').check();
    if (room) await page.locator('#room-id-input').fill(room);
  } else await page.locator('#room-form input[name=mode][value=create]').check();
  await page.locator('#room-form button[type=submit]').click();
}

test('S6-11 page: room closed keeps a closed summary; reconnecting on the same page starts a new summary; second-game leave and window close stay ordered', async ({ page, context }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const hostFrames = track(page);
  await page.goto('/');
  await page.locator('#room-button').click();
  await submitRoom(page, { mode: 'create', name: '玩家甲' });
  await expect(page.locator('#phase-pill')).toHaveText('等待准备');
  const room1 = (await appState(page)).snapshot.room_id;
  const firstConn = await connSnapshot(page);
  expect(firstConn.status).toBe('ready');
  const firstLabel = 'CONN ' + firstConn.trace_id.slice(0, 8).toUpperCase();
  await expect(page.locator('#connection-trace-id')).toHaveText(firstLabel);

  const peerPopup = context.waitForEvent('page');
  await page.locator('#invite-peer').click();
  const peer = await peerPopup;
  const peerErrors = [];
  peer.on('pageerror', error => peerErrors.push(String(error)));
  track(peer);
  await peer.waitForLoadState();
  await submitRoom(peer, { mode: 'join', name: '玩家乙', room: room1 });
  await expect(page.locator('#peer-name')).toContainText('玩家乙');

  // 1) Peer leaves while the room is still Waiting: the dev room broadcasts a closed snapshot,
  //    emits RoomClosed(expired) to the survivor and closes its socket.
  const hostSentBeforeClose = hostFrames.sent.length;
  await peer.locator('#leave-game').click();
  await peer.locator('#confirm-leave').click();

  await expect(page.locator('#phase-pill')).toHaveText('连接已断开');
  await expect(page.locator('#notice-text')).toContainText('连接已断开，请重新开始。');
  await expect(page.locator('#end-turn')).toBeDisabled();
  await expect(page.locator('#connection-status')).toHaveText('连接已断开');
  await expect(page.locator('#connection-summary')).toContainText('连接已断开，以上为断开前的摘要。');
  await expect(page.locator('#hand .card:not([disabled])')).toHaveCount(0);
  await expect.poll(async () => (await appState(page)).connected).toBe(false);
  let st = await appState(page);
  expect(st.snapshot?.phase).toBe('Closed');
  expect(st.snapshot?.room_id).toBe(room1);
  const closedConn = await connSnapshot(page);
  expect(closedConn.trace_id).toBe(firstConn.trace_id);
  expect(closedConn.status).toBe('closed');
  expect(closedConn.events).toEqual(firstConn.events);
  await expect(page.locator('#connection-trace-id')).toHaveText(firstLabel);
  const roomClosed = hostFrames.received.filter(m => m.type === 'RoomClosed');
  expect(roomClosed).toHaveLength(1);
  expect(roomClosed[0].payload.snapshot.phase).toBe('Closed');
  expect(roomClosed[0].payload.reason).toBe('expired');
  expect(hostFrames.sent.slice(hostSentBeforeClose).filter(m => m.type === 'LeaveRoom')).toHaveLength(0);
  await peer.close();
  expect(peerErrors).toEqual([]);

  // 2) Reconnect on the same page: a new connection_start replaces the closed summary,
  //    the play trace resets, and no trace from the old room is carried over.
  await page.locator('#room-button').click();
  await submitRoom(page, { mode: 'create', name: '玩家甲' });
  await expect(page.locator('#phase-pill')).toHaveText('等待准备');
  await expect(page.locator('#connection-status')).toHaveText('连接就绪');
  const secondConn = await connSnapshot(page);
  expect(secondConn.status).toBe('ready');
  expect(secondConn.trace_id).not.toBe(firstConn.trace_id);
  expect(secondConn.events.map(e => [e.node, e.outcome])).toEqual([['connection_start', 'entered'], ['connection_ready', 'passed']]);
  const secondLabel = 'CONN ' + secondConn.trace_id.slice(0, 8).toUpperCase();
  await expect(page.locator('#connection-trace-id')).toHaveText(secondLabel);
  await expect(page.locator('#connection-summary')).not.toContainText('断开前的摘要');
  await expect(page.locator('#connection-summary')).toContainText('本机 WS 明文连接');
  await expect(page.locator('#trace-id')).toHaveText('TRACE —');
  st = await appState(page);
  expect(st.connected).toBe(true);
  expect(st.snapshot?.room_id).not.toBe(room1);
  expect(st.snapshot?.phase).toBe('Waiting');
  const emptyExport = await exported(page);
  expect(emptyExport.connection.trace_id).toBe(secondConn.trace_id);
  expect(emptyExport.connection.status).toBe('ready');
  expect(emptyExport.traces).toEqual([]);

  // 3) Second game on the same page: both players join, start, host plays once.
  const secondRoom = st.snapshot.room_id;
  const peer2Popup = context.waitForEvent('page');
  await page.locator('#invite-peer').click();
  const peer2 = await peer2Popup;
  const peer2Errors = [];
  peer2.on('pageerror', error => peer2Errors.push(String(error)));
  const peer2Frames = track(peer2);
  await peer2.waitForLoadState();
  await submitRoom(peer2, { mode: 'join', name: '玩家乙', room: secondRoom });
  await expect(page.locator('#peer-name')).toContainText('玩家乙');
  await page.locator('#ready-player').click();
  await peer2.locator('#ready-player').click();
  await expect(page.locator('#start-battle')).toBeEnabled();
  await page.locator('#start-battle').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(peer2.locator('#phase-pill')).toHaveText('玩家行动');
  expect((await connSnapshot(page)).trace_id).toBe(secondConn.trace_id);
  expect(await playOne(page)).toBe(true);
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  const afterPlay = await exported(page);
  expect(afterPlay.traces).toHaveLength(1);
  expect(afterPlay.traces[0].connection_trace_id).toBe(secondConn.trace_id);
  expect(afterPlay.connection.trace_id).toBe(secondConn.trace_id);

  // 4) Cancel leaving: no LeaveRoom frame, same revision and same connection trace; the game stays playable.
  const revBeforeCancel = (await appState(page)).snapshot.revision;
  const sentBeforeCancel = hostFrames.sent.length;
  await page.locator('#leave-game').click();
  await expect(page.locator('#leave-dialog')).toBeVisible();
  await page.locator('#leave-dialog .dialog-actions button[data-close="leave-dialog"]').click();
  await expect(page.locator('#leave-dialog')).toBeHidden();
  st = await appState(page);
  expect(st.connected).toBe(true);
  expect(st.snapshot?.revision).toBe(revBeforeCancel);
  expect(hostFrames.sent.slice(sentBeforeCancel).filter(m => m.type === 'LeaveRoom')).toHaveLength(0);
  expect((await connSnapshot(page)).trace_id).toBe(secondConn.trace_id);
  expect(await playOne(page)).toBe(true);
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  const afterCancelPlay = await exported(page);
  expect(afterCancelPlay.traces).toHaveLength(2);
  expect(afterCancelPlay.traces.every(t => t.connection_trace_id === secondConn.trace_id)).toBe(true);

  // 5) Confirm leaving: one LeaveRoom frame, applied reply, idle state and "已离开" within 3 s;
  //    the connection summary stays on the second trace and reads closed.
  const sentBeforeLeave = hostFrames.sent.length, receivedBeforeLeave = hostFrames.received.length;
  await page.locator('#leave-game').click();
  const leaveStartedAt = Date.now();
  await page.locator('#confirm-leave').click();
  await expect(page.locator('#notice-text')).toContainText('已离开');
  const leaveElapsedMs = Date.now() - leaveStartedAt;
  expect(leaveElapsedMs).toBeLessThanOrEqual(3000);
  await expect.poll(async () => (await appState(page)).snapshot).toBeNull();
  st = await appState(page);
  expect(st.connected).toBe(false);
  expect(st.busy).toBe(false);
  await expect(page.locator('#phase-pill')).toHaveText('等待开始');
  await expect(page.locator('#end-turn')).toBeDisabled();
  await expect(page.locator('#connection-status')).toHaveText('连接已断开');
  await expect(page.locator('#connection-summary')).toContainText('以上为断开前的摘要。');
  const leaveConn = await connSnapshot(page);
  expect(leaveConn.trace_id).toBe(secondConn.trace_id);
  expect(leaveConn.status).toBe('closed');
  const leaveSent = hostFrames.sent.slice(sentBeforeLeave).filter(m => m.type === 'LeaveRoom');
  expect(leaveSent).toHaveLength(1);
  expect(hostFrames.sent.slice(sentBeforeLeave).filter(m => m.type !== 'LeaveRoom')).toEqual([]);
  const leaveReplies = hostFrames.received.slice(receivedBeforeLeave).filter(m => m.type === 'LeaveRoomResult');
  expect(leaveReplies).toHaveLength(1);
  expect(leaveReplies[0].payload.status).toBe('applied');
  await expect(peer2.locator('#phase-pill')).toHaveText('战斗中止');

  // 6) Second-game window close: the peer fires pagehide -> transport close only, with zero frames sent
  //    (no LeaveRoom and no play/end-turn). Its connection summary reads closed on the same trace.
  const peerConnBeforeClose = await connSnapshot(peer2);
  const peer2SentBeforeClose = peer2Frames.sent.length;
  await peer2.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await expect(peer2.locator('#connection-status')).toHaveText('连接已断开');
  const peerConnAfterClose = await connSnapshot(peer2);
  expect(peerConnAfterClose.trace_id).toBe(peerConnBeforeClose.trace_id);
  expect(peerConnAfterClose.status).toBe('closed');
  expect(peer2Frames.sent.slice(peer2SentBeforeClose)).toEqual([]);
  await peer2.close();
  expect(peer2Errors).toEqual([]);

  // The leaver page is not affected by the peer window closing, and the room is gone right away:
  // there is no delayed second-game closeRoom timer to race with the next room.
  await expect(page.locator('#notice-text')).toContainText('已离开');
  st = await appState(page);
  expect(st.snapshot).toBeNull();
  expect(st.connected).toBe(false);
  await page.waitForTimeout(300);
  const stale = await context.newPage();
  await stale.goto(`/?room=${secondRoom}`);
  await expect(stale.locator('#room-dialog')).toBeVisible();
  await stale.locator('#player-name').fill('迟到玩家');
  await stale.locator('#room-form button[type=submit]').click();
  await expect(stale.locator('#notice-text')).toContainText('未找到房间');
  await stale.close();
  expect(errors).toEqual([]);
});

test('abrupt transport loss shows the closed summary and disables play; the next connect on the same page drops the old play traces', async ({ page }) => {
  let closeSocket = null;
  await page.routeWebSocket('**/socket', ws => {
    ws.connectToServer();
    closeSocket = () => ws.close();
  });
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const frames = track(page);
  await page.goto('/');
  await page.locator('#quick-start').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  expect(await playOne(page)).toBe(true);
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  const first = await connSnapshot(page);
  expect(first.status).toBe('ready');
  const before = await exported(page);
  expect(before.traces).toHaveLength(1);
  expect(before.traces[0].connection_trace_id).toBe(first.trace_id);
  expect(closeSocket).toBeTruthy();

  await closeSocket();
  await expect(page.locator('#connection-status')).toHaveText('连接已断开');
  await expect(page.locator('#connection-summary')).toContainText('以上为断开前的摘要。');
  await expect(page.locator('#phase-pill')).toHaveText('连接已断开');
  await expect(page.locator('#end-turn')).toBeDisabled();
  await expect(page.locator('#notice-text')).toContainText('连接已断开，请重新开始。');
  expect(await page.locator('[data-card]:not([disabled])').count()).toBe(0);
  const closed = await connSnapshot(page);
  expect(closed.trace_id).toBe(first.trace_id);
  expect(closed.status).toBe('closed');
  expect(closed.events).toEqual(first.events);
  const st = await appState(page);
  expect(st.connected).toBe(false);
  expect(st.snapshot?.phase).toBe('PlayerPhase');

  // Same page reconnect: new trace_id, fresh summary, no stale traces from the dropped connection.
  await page.locator('#room-button').click();
  await submitRoom(page, { mode: 'create', name: '玩家甲' });
  await expect(page.locator('#phase-pill')).toHaveText('等待准备');
  await expect(page.locator('#connection-status')).toHaveText('连接就绪');
  const second = await connSnapshot(page);
  expect(second.trace_id).not.toBe(first.trace_id);
  expect(second.status).toBe('ready');
  expect(second.events.map(e => e.node)).toEqual(['connection_start', 'connection_ready']);
  await expect(page.locator('#connection-summary')).not.toContainText('断开前的摘要');
  await expect(page.locator('#trace-id')).toHaveText('TRACE —');
  const after = await exported(page);
  expect(after.connection.trace_id).toBe(second.trace_id);
  expect(after.traces).toEqual([]);
  expect(errors).toEqual([]);
});