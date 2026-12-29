// Manual, explicit Windows host check. Does not run as part of npm test.
// One local pair on the selected private NIC. Never print credentials or page errors.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { addresses } from '../../server/lan/access.mjs';
import { hostChatRoom } from '../../server/lan/chat-entry.mjs';
import { createRoomJoiner } from '../../server/lan/seat.mjs';
import { withPlayer } from '../../server/lan/browser.mjs';
import { prepareChatRoom } from '../../server/lan/windows.mjs';
import { enterGame } from '../../server/lan/room.mjs';
import { pageRound } from './lan-chat-page.mjs';

let stage = 'preflight';
async function run() {
  const [adapter, option, ...rest] = process.argv.slice(2);
  const temporary = option === '--temporary-rules';
  if (process.platform !== 'win32' || !adapter || rest.length || (!temporary && option !== '--inspect-only')) {
    throw new Error('Parameters required');
  }
  const choices = addresses().filter(nic => nic.name === adapter);
  assert.equal(choices.length, 1);
  const password = randomBytes(12).toString('hex');
  stage = 'host';
  const server = await hostChatRoom(choices[0].address, password, info => prepareChatRoom(info, temporary));
  try {
    stage = 'browser';
    await withPlayer(server.host, async host => {
      stage = 'seat 1';
      await enterGame(host, { code: server.code, locked: true, chat: true });
      const code = await server.publishedCode();
      assert.ok(code === server.code);
      stage = 'discovery';
      const join = createRoomJoiner('lan-chat');
      await assert.rejects(join(code, ''), /NEED_PASSWORD/);
      await assert.rejects(join(code, 'invalid'), /WRONG_PASSWORD/);
      const access = await join(code, password);
      assert.equal(access.invite.mode, 'lan-chat');
      stage = 'seat 2';
      await withPlayer(access.invite, async guest => {
        await enterGame(guest, { room: access.room, code, locked: true, chat: true });
        await pageRound(host, guest, code, password, access.room, s => { stage = s; });
        stage = 'shutdown';
        await server.close();
      });
    });
  } finally {
    await server.close();
  }
  console.log(JSON.stringify({ sameMachine: true, listeners: 3, temporary, seats: 2,
    passwordChecks: 3, messages: 2, playAfterClose: true, shutdown: true }));
}

try { await run(); }
catch (error) {
  const known = ['FIREWALL', 'NETWORK_PROFILE', 'DECLINED', 'CLEANUP_FAILED', 'LAN_CHILD_UNAVAILABLE',
    'UNREACHABLE', 'IDENTITY', 'NETWORK', 'CLOSED', 'CHAT_MODE', 'EADDRINUSE'];
  const reason = [error.message, error.code].find(value => known.includes(value)) ?? 'FAILED';
  console.error(JSON.stringify({ stage, reason }));
  process.exitCode = 1;
}
