import { test, expect } from '@playwright/test';

test('formal page mounts the tactical chat panels and keeps non-QUIC entry locked', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(page.locator('#chat-mount')).toHaveClass(/tactics-chat/);
  await expect(page.locator('#chat-trace-mount')).toHaveClass(/chat-trace/);
  await expect(page.locator('#chat-trace-mount .chat-flow-node')).toHaveCount(9);
  await expect(page.locator('#chat-status')).toHaveText('尚未开启');
  await expect(page.locator('#chat-open')).toBeDisabled();
  await expect(page.locator('#chat-text')).toBeDisabled();
  await expect(page.locator('#chat-hint')).toContainText('不会回退明文');
  await expect(page.locator('#chat-entry-row')).toBeHidden();
  expect(errors).toEqual([]);
});

test('room dialog exposes explicit chat entry selection only when supported', async ({ page }) => {
  await page.goto('/');
  await page.locator('#room-button').click();
  await expect(page.locator('#room-dialog')).toBeVisible();
  await expect(page.locator('#chat-entry-row')).toBeHidden();
});