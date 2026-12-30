// Only the documented browser APIs are used. Rejected calls must not produce
// a game decision. Join, ready and start are independent positive controls.
export async function checkEligibility() {
  const { createSession } = await import('/transport/session.mjs');
  const { openWebTransport } = await import('/transport/webtransport.mjs');
  const peers = [];
  async function until(test) {
    const end = performance.now() + 7000;
    while (!test()) {
      if (performance.now() >= end) throw new Error('expected browser event');
      await new Promise(done => setTimeout(done, 20));
    }
  }
  function check(ok) { if (!ok) throw new Error('eligibility condition'); }
  async function connect() {
    let view, lost = false;
    const session = createSession(openWebTransport, {
      chat: true,
      onMessage(m) { if (m.payload.snapshot) view = m.payload.snapshot; },
      onActivity() {}, onClose() { lost = true; }, onError() { lost = true; },
    });
    peers.push(session);
    await session.connect();
    const request = async (type, payload) => {
      const reply = await session.request(session.command(type, view, payload));
      check(reply.payload.status === 'applied');
    };
    const inbox = [];
    const open = () => session.openChat({ onFrame: frame => inbox.push(frame) });
    return {
      async rejected() {
        await open();
        await until(() => inbox.length);
        const frame = inbox.shift();
        check(frame.kind === 'reject' && frame.reason === 'NOT_ELIGIBLE');
      },
      async ai() {
        await session.request({ web_demo_version: 1, type: 'QuickStart',
          command_id: crypto.randomUUID(), scenario: 'normal', display_name: '联调' });
        await until(() => view?.phase === 'PlayerPhase');
      },
      async join(target = null) {
        await request('JoinRoom', { mode: target ? 'join' : 'create', display_name: '联调',
          target_room_id: target, experiment_run_id: null });
        return view.room_id;
      },
      ready: () => request('SetReady', { ready: true, lobby_generation: view.lobby_generation }),
      async start() {
        await until(() => view.players.length === 2 && view.players.every(p => p.ready));
        await request('StartBattle', { lobby_generation: view.lobby_generation });
      },
      async pending() {
        await until(() => view?.phase === 'PlayerPhase');
        const stream = await open();
        check(await open().then(() => false, err => err.message === 'ALREADY_OPEN'));
        const end = session.command('EndTurn', view);
        let rejected = false;
        try { await stream.send(end); } catch (err) { rejected = err.message === 'BAD_FRAME'; }
        check(rejected);
        return stream;
      },
      async sync() {
        const before = view;
        const reply = await session.request(session.command('SyncState', view));
        check(!lost && !inbox.length && reply.type === 'StateUpdate' && reply.payload.reason === 'sync');
        check(view.revision === before.revision && view.round === before.round &&
          view.room_id === before.room_id && view.players.every(p => !p.ended_turn));
      },
    };
  }
  try {
    const ai = await connect();
    await ai.ai();
    await ai.rejected();
    await ai.sync();
    const a = await connect(), b = await connect();
    await a.rejected();
    await b.join(await a.join());
    await a.ready();
    await b.ready();
    await a.start();
    const pending = await a.pending();
    await a.sync();
    await b.sync();
    await pending.send({ v: 1, kind: 'cancel' });
    return ['ai', 'unjoined', 'duplicate', 'wrong-channel'];
  } finally {
    for (const peer of peers) peer.disconnect();
  }
}
