import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { practice } from '../../server/lan/practice.mjs';
import { playOne, scene } from '../e2e/actions.mjs';

await practice({ headless: true, async onReady(page) {
  const lesson = page.locator('#link-lesson');
  await expect(lesson).toHaveCount(1);
  await expect(page.locator('#peer-name')).toContainText('AI');
  const revision = () => page.locator('#revision-label').innerText();
  const before = await revision();
  await page.click('[data-chat-node="encrypt"]');
  await expect(lesson.locator('code')).toContainText('Seal');
  await lesson.locator('[data-sub="0"]').click();
  await lesson.locator('.ld-round summary').click();
  await lesson.locator('[data-r="1"]').click();
  await expect(lesson.locator('.ld-mat i')).toHaveCount(32);
  await lesson.locator('[data-cmd="changed"]').click();
  await lesson.locator('[data-step="6"]').click();
  await expect(lesson).toContainText('拒收');
  await page.click('[data-node="transport_protect"]');
  await page.locator('#lesson-topics button').last().click();
  await expect(lesson.locator('code')).toContainText('AES');
  assert.equal(await revision(), before);
  const hp = () => page.evaluate(() => {
    const rect = css => document.querySelector(css).getBoundingClientRect();
    const bar = rect('.enemy-hp'), caption = rect('#enemy-hp-label'), arena = rect('.battlefield');
    return bar.height >= 3 && caption.bottom <= arena.bottom && bar.bottom <= arena.bottom;
  });
  assert.ok(await hp());
  await playOne(page);
  assert.ok(await hp());
  await scene(page, 'forged_value');
  await expect(page.locator('#run-forged')).toBeEnabled();
  await page.close();
} });
console.log('PASS AI game, AES steps, rejection sample, no revision changes, enemy HP, experiment switch');
