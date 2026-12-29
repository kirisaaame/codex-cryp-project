import assert from 'node:assert/strict';

// Drive the existing game controls. No injected game state or chat events.
export async function changeBattle({ pages, views, expect, snapshot, playOne, click,
  pair, send, fingerprint, compareViews, first, stage }) {
  const [host, guest] = pages;
  const both = fn => Promise.all(pages.map(fn));
  const cleared = async () => {
    await both(p => expect(p.locator('#chat-text')).toBeDisabled());
    await both(p => expect(p.locator('.chat-message')).toHaveCount(0));
    await both(async p => assert.ok((await fingerprint(p)) !== first));
  };
  stage('finish battle with active chat');
  for (let r = 0; r < 24; r++) {
    const before = await snapshot(host);
    if (before.phase === 'Victory') break;
    assert.equal(before.phase, 'PlayerPhase');
    for (const page of pages) {
      const current = await snapshot(page);
      const me = current.players.find(p => p.player_id === current.viewer_player_id);
      if (current.phase !== 'PlayerPhase' || !me.hp || me.ended_turn || current.round !== before.round) continue;
      for (let n = 0; n < 10; n++) {
        if (!await playOne(page) || (await snapshot(page)).phase !== 'PlayerPhase') break;
      }
      if ((await snapshot(page)).phase === 'PlayerPhase') await click(page, 'end-turn');
    }
    await both(p => expect.poll(async () => {
      const now = await snapshot(p);
      return now.round !== before.round || now.phase === 'Victory';
    }, { timeout: 15000 }).toBe(true));
  }
  await both(p => expect(p.locator('#phase-pill')).toHaveText('战斗胜利'));
  await cleared();
  stage('new lobby');
  await click(host, 'restart-battle');
  await both(p => expect(p.locator('#phase-pill')).toHaveText('等待准备'));
  await cleared();
  const lobby = await snapshot(host);
  assert.equal(lobby.room_id, views[0].room_id);
  assert.equal(lobby.lobby_generation, views[0].lobby_generation + 1);
  stage('replace teammate');
  await click(guest, 'leave-game');
  await click(guest, 'confirm-leave');
  await expect(guest.locator('#notice-text')).toContainText('已离开');
  // A lobby closes on departure. There is no replacement seat in the old
  // room. Keep this host page and start another room with a new session.
  await expect.poll(() => host.evaluate(async () =>
    (await import('/game/view.mjs')).state.connected)).toBe(false);
  stage('new room');
  await click(host, 'room-button');
  await host.check('#chat-entry-input');
  await host.locator('#room-form input[value=create]').check();
  await host.click('#room-form button[type=submit]');
  await expect(host.locator('#phase-pill')).toHaveText('等待准备');
  const replacement = (await snapshot(host)).room_id;
  assert.notEqual(replacement, lobby.room_id);
  stage('new teammate');
  await guest.goto('https://localhost:3000');
  await click(guest, 'room-button');
  await guest.check('#chat-entry-input');
  await guest.locator('#room-form input[value=join]').check();
  await guest.fill('#room-id-input', replacement);
  await guest.fill('#player-name', '联调');
  await guest.click('#room-form button[type=submit]');
  await expect(guest.locator('#phase-pill')).toHaveText('等待准备');
  stage('start with new teammate');
  for (const p of pages) await click(p, 'ready-player');
  await click(host, 'start-battle');
  await both(p => expect(p.locator('#phase-pill')).toHaveText('玩家行动'));
  const next = await both(snapshot);
  compareViews(next, next[0].revision);
  assert.notEqual(next[0].battle_id, views[0].battle_id);
  assert.notEqual(next[1].viewer_player_id, views[1].viewer_player_id);
  await cleared();
  stage('new chat');
  const fresh = await pair();
  assert.ok(fresh && first !== fresh);
  stage('new teammate message');
  await send(guest, host, '新队友');
  await send(host, guest, '收到来信');
  stage('replacement views');
  await expect(host.locator('.chat-message p')).toHaveText(['新队友']);
  await expect(guest.locator('.chat-message p')).toHaveText(['收到来信']);
  assert.deepEqual(await both(snapshot), next);
  stage('switch scene');
  await host.locator('[data-scene="duplicate_request"]').click();
  stage('confirm switch');
  await click(host, 'start-scene');
  // Ordinary rooms must reject the dedicated experiment. The launcher
  // exercises its successful start separately in tests/s7/fixed.mjs.
  stage('ordinary room refuses fixed experiment');
  const refusal = await host.evaluate(async () => (await import('/shared/cards.mjs')).ERROR_TEXT.SERVER_BUSY);
  assert.ok(refusal);
  await expect(host.locator('#notice-text')).toContainText(refusal);
  assert.equal(await snapshot(host), null);
  stage('old battle aborted');
  await expect(guest.locator('#phase-pill')).toHaveText('战斗中止', { timeout: 45000 });
  stage('cleared after switch');
  await cleared();
  await both(async p => assert.ok((await fingerprint(p)) !== fresh));
  stage('switch to solo');
  await host.locator('[data-scene="normal"]').click();
  await click(host, 'start-scene');
  await expect(host.locator('#phase-pill')).toHaveText('玩家行动');
  const solo = await snapshot(host);
  assert.notEqual(solo.room_id, replacement);
  assert.notEqual(solo.battle_id, next[0].battle_id);
  await cleared();
  return ['victory', 'restart', 'replacement', 'reverified', 'fixed-refused', 'solo'];
}
