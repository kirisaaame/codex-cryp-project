// Real browser Worker, frame parser, controller and DOM. Only the chat stream
// is in memory. No fixture record or fingerprint is written to disk or sent
// to a room. The two pages continue playing through the regular game stream.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

async function createEndpoint(instance) {
  const { state } = await import('/game/view.mjs');
  const { startChat } = await import('/transport/chat.mjs');
  const { encodeFrame } = await import('/transport/frame.mjs');
  const { createTacticsChat } = await import('/chat/ui.mjs');
  const { createTacticsChatController } = await import('/chat/controller.mjs');
  const getSnapshot = () => state.snapshot;
  const mount = document.createElement('div'), traceMount = document.createElement('div');
  const view = createTacticsChat({ mount, traceMount, available: true, getSnapshot });
  const pending = [];
  // Also check intermediate renders. Clearing a message later cannot make
  // a transient delivery of the rejected sample pass.
  let badDisplay = false;
  const observer = new MutationObserver(changes => {
    for (const change of changes) for (const node of change.addedNodes) {
      if (node.textContent.includes('不得显示')) badDisplay = true;
    }
  });
  observer.observe(mount.querySelector('#chat-messages'), { childList: true, subtree: true });
  let input, releases = 0;
  const transport = {
    async createBidirectionalStream() {
      return {
        readable: new ReadableStream({ start(controller) { input = controller; } }),
        writable: new WritableStream({
          write(bytes) {
            const frame = JSON.parse(new TextDecoder().decode(bytes.subarray(4)));
            if (['handshake', 'record'].includes(frame.kind)) pending.push(frame);
          },
        }),
      };
    },
  };
  const ctrl = createTacticsChatController({
    openChat: callbacks => startChat(transport, new AbortController().signal, callbacks, () => releases++),
    getInstance: () => instance, getSnapshot, view,
  });
  async function waitFor(test) {
    const end = performance.now() + 10000;
    while (!test()) {
      if (performance.now() > end) throw new Error('local chat condition timed out');
      await new Promise(done => setTimeout(done, 20));
    }
  }
  const locked = () => mount.querySelector('#chat-text').disabled;
  const messages = () => [...mount.querySelectorAll('.chat-message p')].map(p => p.textContent);
  return {
    open: () => ctrl.open(),
    emit: frame => input.enqueue(encodeFrame(JSON.stringify(frame))),
    boundary(size) {
      const frame = JSON.stringify({ v: 1, kind: 'reject', reason: 'NOT_ELIGIBLE' });
      input.enqueue(encodeFrame(frame.padEnd(size, ' ')));
    },
    async take() {
      await waitFor(() => pending.length);
      return pending.shift();
    },
    async fingerprint() {
      await waitFor(() => !mount.querySelector('#chat-verify').disabled);
      return mount.querySelector('#chat-fingerprint').textContent.replace(/[\s:]/g, '').toLowerCase();
    },
    verify: value => ctrl.verify(value),
    send: text => ctrl.sendText(text),
    mark: () => ctrl.sendMarker('focus'),
    locked,
    ready: () => waitFor(() => !locked()),
    history: expected => waitFor(() => JSON.stringify(messages()) === JSON.stringify(expected)),
    blocked: label => waitFor(() =>
      traceMount.querySelector('[data-chat-node="block"] .node-state')?.textContent === label),
    close: () => ctrl.close(),
    released: n => waitFor(() => releases === n && locked() && !messages().length && !pending.length),
    displayedInvalid: () => badDisplay,
    dispose() {
      observer.disconnect();
      ctrl.lifecycleReset();
    },
  };
}

export async function checkChatRecords(pages, nextRound, unchanged, setStage) {
  const instance = randomUUID();
  const peers = await Promise.all(pages.map(p => p.evaluateHandle(createEndpoint, instance)));
  const [a, b] = peers.map(handle => (op, arg) =>
    handle.evaluate((endpoint, [method, value]) => endpoint[method](value), [op, arg]));
  const both = (op, arg) => Promise.all([a(op, arg), b(op, arg)]);
  const transfer = async (from, to) => to('emit', await from('take'));
  async function connect(generation) {
    setStage('bind ' + generation);
    assert.ok((await both('open')).every(Boolean));
    const bound = { v: 1, kind: 'bound', generation };
    await b('emit', { ...bound, role: 'responder' });
    await a('emit', { ...bound, role: 'initiator' });
    setStage('handshake ' + generation);
    await transfer(a, b);
    await transfer(b, a);
    await transfer(a, b);
    const [x, y] = await both('fingerprint');
    assert.ok(x && x === y);
    assert.ok((await both('locked')).every(Boolean));
    setStage('verify ' + generation);
    assert.ok(await a('verify', y) && await b('verify', x));
    await transfer(a, b);
    await transfer(b, a);
    await both('ready');
    return x;
  }
  try {
    const first = await connect(1);
    setStage('valid');
    assert.ok(await a('send', '第一轮'));
    const record = await a('take');
    await b('emit', record);
    await b('history', ['第一轮']);
    setStage('duplicate');
    await b('emit', record);
    await b('blocked', '重复');
    await b('history', ['第一轮']);
    await b('ready');
    assert.ok(await a('mark'));
    const marker = await a('take');
    await unchanged();
    const views = await nextRound();
    setStage('expired');
    await b('emit', marker);
    await b('blocked', '过期');
    await b('history', ['第一轮']);
    await b('ready');
    await unchanged(views);
    assert.ok((await both('close')).every(Boolean));
    await both('released', 1);
    assert.ok(await connect(2) !== first);
    setStage('stale');
    await b('emit', record);
    await b('blocked', '旧代');
    await b('history', []);
    await b('ready');
    await unchanged(views);
    setStage('authenticated');
    assert.ok(await a('send', '第二轮'));
    await transfer(a, b);
    await b('history', ['第二轮']);
    setStage('invalid sample');
    assert.ok(await a('send', '不得显示'));
    const invalid = await a('take');
    // A same-size placeholder exercises the Worker's authentication failure.
    invalid.data = Buffer.alloc(Buffer.from(invalid.data, 'base64').length).toString('base64');
    await b('emit', invalid);
    await b('blocked', '认证失败');
    assert.ok(await a('close'));
    await both('released', 2);
    assert.equal(await b('displayedInvalid'), false);
    await unchanged(views);
    setStage('frame boundary');
    assert.ok(await b('open'));
    await b('boundary', 4096);
    await b('blocked', '不符合条件');
    await b('released', 3);
    setStage('oversized frame');
    assert.ok(await b('open'));
    await b('boundary', 4097);
    await b('blocked', '帧无效');
    await b('released', 4);
    await unchanged(views);
    return views;
  } finally {
    await both('dispose');
    await Promise.all(peers.map(handle => handle.dispose()));
  }
}
