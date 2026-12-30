import { test, expect } from '@playwright/test';

test('Esc closes the guide overlay before cancelling the selected card and target', async ({ page }) => {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 1366, height: 768 }, { width: 960, height: 640 }]) {
    await page.setViewportSize(viewport);
    await page.goto('/');
    await page.locator('#quick-start').click();
    await expect(page.locator('#phase-pill')).toHaveText('玩家行动');

    const card = page.locator('.card:not([disabled])').first();
    await card.click();
    const target = page.locator('#enemy-target.targetable, #self-target.targetable, #peer-target.targetable').first();
    await target.click();
    await expect(page.locator('#selection-bar')).toBeVisible();
    await expect(page.locator('#confirm-card')).toBeEnabled();
    const energy = await page.locator('#energy-value').innerText();

    const guide = page.locator('[data-guide="hybrid"]');
    await guide.click();
    await expect(page.locator('#guide-overlay')).toBeVisible();
    await page.locator('#guide-back').click();
    await expect(page.locator('#guide-overlay')).toBeHidden();
    await expect(page.locator('#selection-bar')).toBeVisible();
    await expect(page.locator('#confirm-card')).toBeEnabled();

    await guide.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#guide-overlay')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#guide-overlay')).toBeHidden();
    await expect(guide).toBeFocused();
    await expect(page.locator('#selection-bar')).toBeVisible();
    await expect(page.locator('.card.selected')).toHaveCount(1);
    await expect(page.locator('.chosen-target')).toHaveCount(1);
    await expect(page.locator('#confirm-card')).toBeEnabled();
    await page.waitForTimeout(150);
    await expect(page.locator('#energy-value')).toHaveText(energy);

    await page.keyboard.press('Escape');
    await expect(page.locator('#selection-bar')).toBeHidden();
    await expect(page.locator('.card.selected')).toHaveCount(0);
    await expect(page.locator('.chosen-target')).toHaveCount(0);
    await expect(page.locator('#confirm-card')).toBeHidden();
    await page.waitForTimeout(150);
    await expect(page.locator('#energy-value')).toHaveText(energy);
  }
});