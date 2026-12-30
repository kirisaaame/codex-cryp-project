// Run in an isolated DOM on the ordinary page. Only the fixed outcomes of
// a local Worker double cross this test boundary. No session receives frames.
// Test the production controller, node labels, transcript and input state.
export async function checkChatFeedback() {
  const { createTacticsChat } = await import('/chat/ui.mjs');
  const { createTacticsChatController } = await import('/chat/controller.mjs');
  const { state } = await import('/game/view.mjs');
  const checks = [];
  function requireValue(ok, stage) {
    if (!ok) throw new Error(stage);
  }
  const eventually = async (test, stage) => {
    for (let i = 0; i < 100; i++) {
      if (test()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(stage);
  };
  for (const ending of ['AUTH_FAILED', 'BAD_FRAME', 'swap', 'restart', 'reset']) {
    const mount = document.createElement('div'), traceMount = document.createElement('div');
    const getSnapshot = () => state.snapshot;
    const view = createTacticsChat({ mount, traceMount, available: true, getSnapshot });
    let callbacks, terminated = false, received = 0;
    // This local test fixture has no real stream, key, fingerprint or plaintext.
    const sample = 'a'.repeat(64);
    const stub = {
      terminate() { terminated = true; },
      postMessage({ op, arg }) {
        let data = {};
        if (op === 'fingerprint') data = sample;
        if (op === 'verify') data = { kind: 'record', seq: 1 };
        if (op === 'receive' && arg.kind === 'record' && arg.seq > 1) {
          received++;
          data = received === 1 ? { entry: { kind: 'text', direction: 'i2r', text: '示例' } }
            : { code: ['DUPLICATE', 'EXPIRED', 'AUTH_FAILED'][received - 2] };
        }
        queueMicrotask(() => this.onmessage?.({ data }));
      },
    };
    const chat = createTacticsChatController({ getSnapshot, view, createWorker: () => stub,
      openChat: async cb => { callbacks = cb; return { send: async () => {}, close() {} }; },
    });
    const messageCount = () => mount.querySelectorAll('.chat-message').length;
    const disabled = () => mount.querySelector('#chat-text').disabled;
    const block = () => traceMount.querySelector('[data-chat-node="block"] .node-state').textContent;
    const emit = frame => callbacks.onFrame({ v: 1, generation: 2, direction: 'i2r', ...frame });
    const record = (seq, generation = 2) => emit({ kind: 'record', generation, seq });
    try {
      await chat.open();
      emit({ kind: 'bound', role: 'responder' });
      emit({ kind: 'handshake', step: 3 });
      await eventually(() => !mount.querySelector('#chat-verify').disabled, 'pending');
      await chat.verify(sample);
      record(1);
      await eventually(() => !disabled(), 'unlock');
      record(2);
      await eventually(() => messageCount() === 1, 'display');
      requireValue(traceMount.querySelectorAll('.chat-flow-node').length === 9, 'nodes');
      if (ending === 'AUTH_FAILED') {
        for (const [seq, generation, label] of [[2, 2, '重复'], [3, 2, '过期'], [4, 1, '旧代']]) {
          record(seq, generation);
          await eventually(() => block() === label, label);
          requireValue(messageCount() === 1 && !disabled(), 'non-fatal block');
          checks.push(label);
        }
        requireValue(received === 3, 'stale did not reach worker');
        record(4);
        await eventually(() => block() === '认证失败', 'auth');
      } else if (ending === 'BAD_FRAME') {
        callbacks.onClose('BAD_FRAME');
        await eventually(() => block() === '帧无效', 'format');
      } else if (ending === 'reset') {
        chat.lifecycleReset();
      } else {
        const next = structuredClone(getSnapshot());
        if (ending === 'swap') next.players[1].player_id = crypto.randomUUID();
        else next.battle_id = crypto.randomUUID();
        chat.syncSnapshot(next);
      }
      await eventually(() => disabled() && terminated && !messageCount(), 'locked and cleared');
      requireValue(!JSON.stringify(view.getEvents()).includes('示例'), 'event privacy');
      checks.push(ending);
    } finally { chat.lifecycleReset(); }
  }
  return checks.length;
}
