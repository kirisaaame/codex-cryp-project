import { expect } from '@playwright/test';

export async function playOne(page) {
  const attacks = page.locator('.card.attack:not([disabled])'), guards = page.locator('.card.guard:not([disabled])'), heals = page.locator('.card.heal:not([disabled])');
  const card = await attacks.count() ? attacks.first() : await guards.count() ? guards.first() : heals.first();
  if (!await card.count()) return false;
  const cost = Number(await card.locator('.card-cost').innerText()), energy = Number(await page.locator('#energy-value').innerText());
  const healing = await card.evaluate(e => e.classList.contains('heal'));
  await card.click(); if (healing) await page.locator('#self-target').click();
  await page.locator('#confirm-card').click(); await expect(page.locator('#energy-value')).toHaveText(String(energy - cost)); return true;
}
export async function scene(page, name) {
  await page.locator(`[data-scene="${name}"]`).click(); await page.locator('#start-scene').click();
  if (name !== 'cert') await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
}
