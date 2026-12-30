import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatRulePreference } from '../server/lan/windows.mjs';

test('chat host: only an explicit per-user choice preselects the temporary rules', async t => {
  const local = await mkdtemp(join(tmpdir(), 'sgl-pref-'));
  t.after(() => rm(local, { recursive: true, force: true }));
  const preference = action => chatRulePreference(action, local);
  assert.equal(await preference('read'), false);
  assert.equal(await preference('--remember-temporary'), true);
  assert.equal(await preference('read'), true);
  assert.equal(await chatRulePreference('read', join(local, 'other')), false);
  const file = join(local, 'SecureGameLink', 'chat-host-temporary-v1');
  assert.equal(await readFile(file, 'utf8'), 'enabled\n');
  await writeFile(file, 'invalid');
  assert.equal(await preference('read'), false);
  await assert.rejects(preference('unknown'), /CHAT_MODE/);
  await preference('--forget-temporary');
  assert.equal(await preference('read'), false);
  assert.equal(await chatRulePreference('read', ''), false);
});
