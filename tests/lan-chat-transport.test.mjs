import test from 'node:test';
import assert from 'node:assert/strict';
import { lanTarget } from '../web/transport/lan-target.mjs';
import { openLanWebTransport, openWebTransport } from '../web/transport/webtransport.mjs';

test('LAN target uses only the selected private HTTPS origin and fixed QUIC port', () => {
  for (const ip of ['10.0.0.1', '172.16.2.1', '172.31.0.1', '192.168.2.3']) {
    assert.equal(lanTarget('https://' + ip + ':3443'), 'https://' + ip + ':3444/game-chat');
  }
  for (const origin of ['http://10.0.0.1:3443', 'https://localhost:3443', 'https://127.0.0.1:3443',
    'https://172.32.0.1:3443', 'https://0.0.0.0:3443', 'https://192.168.1.5:3444',
    'https://10.0.0.1:3443?target=other', 'https://10.0.0.1.example:3443']) {
    assert.throws(() => lanTarget(origin));
  }
  assert.throws(() => openLanWebTransport({ chat: false }), /UNSUPPORTED/);
});

function fixture(t, size = 32, cache = 'no-store', type = 'application/octet-stream') {
  const writes = [], calls = [], targets = [], bytes = new Uint8Array(size).fill(17);
  const old = globalThis.fetch;
  globalThis.fetch = async (url, config) => {
    calls.push([url, config]);
    return new Response(bytes, { headers: { 'cache-control': cache, 'content-type': type } });
  };
  globalThis.location = { origin: 'https://192.168.1.10:3443' };
  globalThis.WebTransport = class {
    constructor(url, options) {
      targets.push([url, options.allowPooling]);
      this.closed = new Promise(resolve => { this.finish = resolve; });
    }
    createBidirectionalStream() {
      return {
        writable: new WritableStream({ write(data) { writes.push(data.slice()); } }),
        readable: new ReadableStream({ start(controller) { controller.close(); } }),
      };
    }
    close() { this.finish(); }
  };
  t.after(() => {
    globalThis.fetch = old;
    delete globalThis.location;
    delete globalThis.WebTransport;
  });
  return { calls, writes, targets };
}

test('explicit LAN mode writes one raw prefix before ready, ticket never enters status', async t => {
  const { calls, writes, targets } = fixture(t);
  const statuses = [];
  const channel = openLanWebTransport({ chat: true, onClose() {}, onStatus: s => statuses.push(s) });
  await channel.ready;
  assert.deepEqual(targets, [['https://192.168.1.10:3444/game-chat', false]]);
  assert.equal(calls.length, 1);
  const [[url, config]] = calls;
  assert.equal(url, '/api/lan/ticket');
  assert.deepEqual([config.method, config.mode, config.credentials, config.redirect, config.cache],
    ['POST','same-origin','same-origin','error','no-store']);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 36);
  assert.equal(new TextDecoder().decode(writes[0].slice(0, 4)), 'LAC1');
  assert.ok(writes[0].slice(4).every(v => v === 17));
  assert.ok(!JSON.stringify(statuses).includes('LAC1'));
  channel.close();
});

test('legacy single and dual loopback factories never request or send tickets', async t => {
  const { calls, writes, targets } = fixture(t);
  for (const chat of [false,true]) {
    const channel = openWebTransport({ chat, onClose() {} });
    await channel.ready;
    channel.close();
  }
  assert.equal(calls.length + writes.length, 0);
  assert.deepEqual(targets.map(([url]) => new URL(url).pathname), ['/game','/game-chat']);
});

test('wrong ticket length, content type and cache policy fail closed', async t => {
  for (const args of [[31], [33], [32,'public'], [32,'no-store','text/plain']]) {
    await t.test(args.join(' '), async t => {
      const { writes, calls } = fixture(t, ...args);
      const channel = openLanWebTransport({ chat: true, onClose() {} });
      await assert.rejects(channel.ready, /LAN_ADMISSION_FAILED/);
      assert.equal(calls.length, 1);
      assert.equal(writes.length, 0);
    });
  }
});
