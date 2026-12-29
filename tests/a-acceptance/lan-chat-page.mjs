import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import { playOne } from '../e2e/actions.mjs';

export async function pageRound(host, guest, code, password, id, progress) {
  const both = fn => Promise.all([host, guest].map(fn));
  const revision = page => page.evaluate(async () => (await import('/game/view.mjs')).state.snapshot.revision);
  progress('real page battle');
  for (const page of [host, guest]) await page.click('#ready-player');
  await host.click('#start-battle');
  await both(p => expect(p.locator('#phase-pill')).toHaveText('玩家行动'));
  assert.deepEqual(await both(revision), [5, 5]);
  progress('real page verification');
  await host.click('#chat-open');
  await both(p => expect(p.locator('#chat-text')).toBeDisabled());
  await guest.click('#chat-open');
  await both(p => expect(p.locator('#chat-verify')).toBeEnabled({ timeout: 16500 }));
  const hashes = await both(async page => (await page.textContent('#chat-fingerprint')).replace(/[\s:]/g, '').toLowerCase());
  assert.ok(/^[0-9a-f]{64}$/.test(hashes[0]) && hashes[0] === hashes[1]);
  for (const [i, page] of [host, guest].entries()) {
    if (i) await both(p => expect(p.locator('#chat-text')).toBeDisabled());
    await page.fill('#chat-fingerprint-input', hashes[1 - i]);
    await page.click('#chat-verify');
  }
  await both(p => expect(p.locator('#chat-text')).toBeEnabled());
  progress('real page delivery');
  const samples = [];
  for (const [sender, receiver] of [[host, guest], [guest, host]]) {
    const sample = '联调' + randomBytes(8).toString('hex');
    samples.push(sample);
    await sender.fill('#chat-text', sample);
    await sender.click('#chat-send');
    await expect(receiver.locator('.chat-message p').filter({ hasText: sample })).toHaveCount(1);
  }
  assert.deepEqual(await both(revision), [5, 5]);
  await both(p => expect(p.locator('#chat-trace-mount .chat-flow-node')).toHaveCount(9));
  progress('real page privacy');
  await both(async page => {
    const [file] = await Promise.all([page.waitForEvent('download'), page.click('#export-events')]);
    try {
      const data = readFileSync(await file.path(), 'utf8');
      const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      for (const value of [id, code, password, ...samples, ...hashes].filter(Boolean)) {
        assert.ok(!data.includes(value) && !storage.includes(value));
      }
    } finally { await file.delete(); }
  });
  progress('real page game after close');
  await host.click('#chat-close');
  await both(p => expect(p.locator('#chat-text')).toBeDisabled());
  assert.ok(await playOne(host));
  await both(p => expect.poll(() => revision(p)).toBe(6));
}
