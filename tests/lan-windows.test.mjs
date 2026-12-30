import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowRoom } from '../server/lan/windows.mjs';

test('Windows: only a private host on 3443 may request rules', async () => {
  let calls = 0;
  const invoke = async (shell, args) => {
    calls++;
    assert.ok(shell.endsWith('powershell.exe'));
    assert.equal(args[3], '-File');
    assert.ok(args[4].endsWith('firewall.ps1'));
    assert.deepEqual(args.slice(5), ['-ServerId', String(process.pid), '-Address', '192.168.7.8']);
    return { stdout: 'READY\r\n' };
  };
  for (const ip of ['127.0.0.1', '192.168.7.8/24', '::1', '203.0.113.2', '10.1.1.1;echo', '']) {
    await assert.rejects(allowRoom(ip, 3443, invoke), /FIREWALL/);
  }
  await assert.rejects(allowRoom('192.168.7.8', 3444, invoke), /FIREWALL/);
  assert.equal(calls, 0);
  await allowRoom('192.168.7.8', 3443, invoke);
  assert.equal(calls, 1);
});

test('Windows: never report ready without a positive acknowledgement', async () => {
  const attempt = run => allowRoom('10.0.0.2', 3443, run);
  for (const [code, reason] of [[10, /NETWORK_PROFILE/], [11, /DECLINED/], [12, /FIREWALL/]]) {
    await assert.rejects(attempt(async () => { throw Object.assign(new Error(), { code }); }), reason);
  }
  await assert.rejects(attempt(async () => ({ stdout: '' })), /FIREWALL/);
});
