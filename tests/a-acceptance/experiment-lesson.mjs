import { practice } from '../../server/lan/practice.mjs';
import { expect } from '@playwright/test';
import { playOne, scene } from '../e2e/actions.mjs';
import { join } from 'node:path';

await practice({ headless: true, async onReady(page) {
  const lesson = page.locator('#experiment-lesson');
  const snap = async name => {
    if (process.env.SGL_LESSON_OUTPUT) await lesson.screenshot({ path: join(process.env.SGL_LESSON_OUTPUT, name + '.png') });
  };
  await page.emulateMedia({ reducedMotion:'no-preference' });
  const errors = [];
  page.on('pageerror', err => errors.push(err.name));
  await page.selectOption('#animation-speed', '4');
  const revision = () => page.locator('#revision-label').innerText();
  const check = async (node, code, name) => {
    await expect(lesson).toBeVisible({ timeout: 6500 });
    await expect(lesson.locator('code')).toHaveText(code);
    const before = await revision();
    await expect(lesson).toHaveAttribute('data-step', '2', { timeout: 5000 });
    await lesson.locator('[data-lab="toggle"]').click();
    await expect(lesson.locator('[data-lab="toggle"]')).toHaveText('播放');
    await page.click('#flow-nodes [data-node="' + node + '"]');
    await expect(lesson).toHaveAttribute('data-step', '2');
    await expect(lesson.locator('.lab-route i.selected')).toHaveText('02');
    await expect(lesson.locator('.lab-route span')).toBeVisible();
    await snap(name);
    await lesson.locator('[data-lab="next"]').click();
    await expect(lesson).toHaveAttribute('data-step', '3');
    await lesson.locator('[data-lab="next"]').click();
    await expect(lesson.locator('[data-lab="toggle"]')).toHaveText('重播');
    await expect(lesson.locator('.lab-route i.selected')).toHaveText(name === 'duplicate' ? '↶' : '04');
    await lesson.locator('[data-lab="toggle"]').click();
    await expect(lesson).toHaveAttribute('data-step', '1');
    await expect(lesson).toHaveClass(/lab-playing/);
    await expect(page.locator('#revision-label')).toHaveText(before);
    console.log('PASS ' + name + ' automatic, pause, advance, replay');
  };
  await scene(page, 'forged_value');
  for (const field of ['damage', 'hp', 'energy']) {
    const rev = await revision();
    await page.selectOption('#forged-field', field);
    await page.click('#run-forged');
    await check('decode', 'UNKNOWN_FIELD', field);
    await expect(lesson.locator('.lab-why')).toContainText(field);
    await expect(page.locator('#revision-label')).toHaveText(rev);
    await page.selectOption('#forged-field', field === 'damage' ? 'energy' : 'damage');
    await expect(lesson.locator('.lab-why')).toContainText(field);
    await page.click('[data-node="transport_protect"]');
    await expect(lesson).toBeHidden();
    await page.click('[data-node="decode"]');
    await expect(lesson).toBeVisible();
    await expect(lesson.locator('.lab-why')).toContainText(field);
    await page.click('#replay-animation');
    await expect(lesson).toBeHidden();
    await expect(lesson).toBeVisible();
    await expect(lesson.locator('.lab-why')).toContainText(field);
  }
  await scene(page, 'duplicate_request');
  await playOne(page);
  await expect(page.locator('#run-duplicate')).toBeEnabled();
  await page.click('#run-duplicate');
  await check('dedup','DUPLICATE_COMMAND','duplicate');
  await scene(page, 'cert');
  await check('certificate_verify','DEPTH_ZERO_SELF_SIGNED_CERT','cert');
  await page.selectOption('#certificate-case','hostname');
  await page.click('#run-certificate');
  await check('certificate_verify','ERR_TLS_CERT_ALTNAME_INVALID','hostname');
  if (await page.locator('#guide-overlay').count()) {
    const links = page.locator('#scenes-panel [data-guide]');
    await expect(links).toHaveCount(10);
    for (const link of await links.all()) {
      await link.click();
      await expect(page.locator('#experiment-guide')).toBeVisible();
      await expect(page.locator('#experiment-guide .lab-track button')).toHaveCount(4);
      await page.keyboard.press('Escape');
      await expect(page.locator('#guide-overlay')).toBeHidden();
    }
    console.log('PASS 10 guide animations and return');
  }
  expect(errors).toEqual([]);
  await page.close();
} });
