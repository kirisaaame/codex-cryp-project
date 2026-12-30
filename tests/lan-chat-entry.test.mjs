import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { prepareChatRoom } from '../server/lan/windows.mjs';
import { EventEmitter } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { createChatEntry, hostChatRoom } from '../server/lan/chat-entry.mjs';
import { cookieName } from '../server/lan/access.mjs';

const origin = 'https://localhost:3443';

async function fixture(t, issue) {
  const counts = { taken: 0, revoked: 0, lost: 0 };
  const entry = await createChatEntry({ origin, peerAllowed: peer => peer !== 'outside',
    hostPeer: 'host', code: 'unused', password: '', onHostLost() { counts.lost++; },
    child: { port: 3444, reserveHost: () => ({
      takeTicket() { counts.taken++; return issue(); },
      cancel() { counts.revoked++; },
    }) },
  });
  t.after(() => entry.close());
  const cookie = cookieName + '=' + entry.hostToken;
  function send({ headers, socket, url = '/api/lan/ticket', method = 'POST' } = {}) {
    const result = Promise.withResolvers();
    const res = Object.assign(new EventEmitter(), {
      headers: {}, setHeader(k, v) { this.headers[k] = v; },
      writeHead(status, headers) {
        this.status = status;
        Object.assign(this.headers, headers);
        this.headersSent = true;
        return this;
      },
      end(data, cb) {
        this.writableFinished = true;
        this.size = data?.length ?? 0;
        cb?.();
        result.resolve(this);
      },
      destroy() { this.destroyed = true; this.emit('close'); },
    });
    entry.handle({ method, url, headers: { cookie, origin, host: new URL(origin).host, ...headers },
      socket: { encrypted: true, remoteAddress: 'host', ...socket } }, res);
    return { res, done: result.promise };
  }
  return { entry, cookie, counts, send };
}

test('LAN chat entry rejects mismatched source, session and request before issuing', async t => {
  const bytes = new Uint8Array(32).fill(1);
  const { entry, counts, send, cookie } = await fixture(t, () => bytes);
  for (const headers of [{ host: 'localhost' }, { origin: undefined }, { origin: 'null' },
    { origin: 'https://other.invalid' }, { upgrade: 'websocket' }, { cookie: undefined },
    { cookie: cookie + '; ' + cookie }, { 'content-length': '1' }, { 'transfer-encoding': 'chunked' }]) {
    assert.equal((await send({ headers }).done).status, 403);
  }
  for (const socket of [{ encrypted: false }, { remoteAddress: 'guest' }, { remoteAddress: 'outside' }]) {
    assert.equal((await send({ socket }).done).status, 403);
  }
  assert.equal((await send({ method: 'GET' }).done).status, 403);
  assert.equal((await send({ url: '/api/lan/ticket?role=join' }).done).status, 403);
  assert.equal(counts.taken, 0);
  assert.throws(() => entry.joined(1), /INVALID_SEAT/);
  const a = send(), b = send();
  assert.equal((await b.done).status, 403);
  const response = await a.done;
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(response.headers['Content-Type'], 'application/octet-stream');
  assert.equal(response.size, 32);
  assert.ok(bytes.every(x => !x));
  entry.joined(1);
  assert.throws(() => entry.joined(1), /INVALID_SEAT/);
  entry.close();
  assert.equal((await send({ method: 'GET', url: '/api/health' }).done).status, 403);
  assert.deepEqual(counts, { taken: 1, revoked: 0, lost: 0 });
});

for (const mode of ['disconnect', 'shutdown', 'bad-size']) {
  test('LAN chat entry cancels once and clears late bytes on ' + mode, async t => {
    const ticket = Promise.withResolvers();
    const { entry, counts, send } = await fixture(t, () => ticket.promise);
    const { res } = send();
    const bytes = new Uint8Array(mode === 'bad-size' ? 31 : 32).fill(1);
    if (mode === 'disconnect') res.destroy();
    if (mode === 'shutdown') entry.close();
    ticket.resolve(bytes);
    await turn();
    assert.notEqual(res.status, 200);
    assert.ok(bytes.every(x => !x));
    entry.close();
    assert.deepEqual(counts, { taken: 1, revoked: 1, lost: mode === 'shutdown' ? 0 : 1 });
    assert.equal((await send().done).status, 403);
  });
}

test('LAN chat launcher requires a supervisor before opening any listener', async () => {
  await assert.rejects(hostChatRoom(undefined, ''), /PREPARE_REQUIRED/);
});

const listener = () => ({ address: '192.168.7.8', pagePort: 3443, quicPort: 3444,
  nodePid: process.pid, rustPid: process.pid + 1, onLost() {} });

// No real privileged process or network operation in these tests.
function monitor() {
  const helper = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
  const args = [];
  return {
    start(path, flags, options) {
      assert.ok(path.endsWith('powershell.exe') && options.windowsHide);
      args.push(...flags.slice(5));
      return helper;
    },
    args,
    line: value => helper.stdout.write(value + '\r\n'),
    exit(code) { helper.stdout.end(); helper.emit('close', code); },
  };
}

test('Windows dual stream requires verified coordinates before any helper launch', async () => {
  let calls = 0;
  for (const invalid of [{ address: '127.0.0.1' }, { pagePort: 3444 }, { quicPort: 3443 },
    { nodePid: 0 }, { rustPid: process.pid }, { rustPid: -1 }, { rustPid: '3' }, { onLost: null }]) {
    await assert.rejects(prepareChatRoom({ ...listener(), ...invalid }, true, () => calls++), /FIREWALL/);
  }
  assert.equal(calls, 0);
});

test('Windows chat defaults to verifying owners without elevation', async () => {
  const guard = monitor(), info = listener();
  const launch = prepareChatRoom(info, undefined, guard.start);
  assert.deepEqual(guard.args, ['-ServerId', String(info.nodePid), '-Address', info.address,
    '-RustId', String(info.rustPid), '-InspectOnly']);
  guard.line('READY');
  guard.exit(0);
  await (await launch)();
});

test('Windows chat requires both startup and cleanup acknowledgements', async () => {
  for (const [code, label] of [[10, /NETWORK_PROFILE/], [11, /DECLINED/], [12, /FIREWALL/]]) {
    const guard = monitor();
    const launch = prepareChatRoom(listener(), true, guard.start);
    guard.exit(code);
    await assert.rejects(launch, label);
  }
  for (const clean of [false, true]) {
    const guard = monitor();
    let lost = 0;
    const launch = prepareChatRoom({ ...listener(), onLost() { lost++; } }, true, guard.start);
    assert.ok(!guard.args.includes('-InspectOnly'));
    guard.line('READY');
    const close = await launch;
    if (clean) {
      const pending = close();
      guard.line('CLEARED');
      guard.exit(0);
      await pending;
      assert.equal(lost, 0);
    } else {
      guard.exit(12);
      assert.equal(lost, 1);
      await assert.rejects(close(), /CLEANUP_FAILED/);
    }
  }
});
