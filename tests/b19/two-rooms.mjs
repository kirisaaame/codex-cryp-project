// Four isolated Firefox contexts. Only the test controller compares fingerprints.
// Do not log command data, raw frames, room identifiers or Worker responses.
import assert from 'node:assert/strict';
import { roomShutdown } from '../room-shutdown.mjs';

export async function connect(lan = false) {
  const { createSession } = await import('/transport/session.mjs');
  const { openWebTransport, openLanWebTransport } = await import('/transport/webtransport.mjs');
  const check = ok => { if (!ok) throw new Error('unexpected observation'); };
  let view, revision, stream, worker, generation = 0, ended = false;
  let releases = 0, seals = 0, delivered = 0, queued = 0, written = 0;
  const inbox = [];
  let shutdown = false;
  const session = createSession(lan ? openLanWebTransport : openWebTransport, {
    chat: true, onMessage(m) {
      if (m.payload.snapshot) view = m.payload.snapshot;
      if (m.type === 'RoomClosed' && m.payload.reason === 'server_shutdown') shutdown = true;
    },
    onActivity() {}, onClose() { ended = true; }, onError() { ended = true; },
  });
  const hello = await session.connect();
  const wait = async condition => {
    const deadline = performance.now() + 8000;
    while (!condition()) {
      check(!ended && performance.now() < deadline);
      await new Promise(done => setTimeout(done, 10));
    }
  };
  const next = async kind => {
    await wait(() => inbox.length);
    const f = inbox.shift();
    check(f.kind === kind && (kind === 'bound' || f.generation === generation));
    return f;
  };
  const request = async (kind, payload) => {
    const reply = await session.request(session.command(kind, view, payload));
    check(reply.payload.status === 'applied');
  };
  // Calls are serialized per endpoint, including the relay acknowledgements.
  const call = (op, arg) => new Promise((resolve, reject) => {
    const fail = () => reject(new Error('worker failure'));
    const timer = setTimeout(fail, 8000);
    worker.onerror = () => { clearTimeout(timer); fail(); };
    worker.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data.code && !(op === 'close' && data.code === 'ENDED')) fail();
      else resolve(data);
    };
    worker.postMessage({ op, arg });
  });
  window.peer = {
    shutdown: () => shutdown,
    async join(target) {
      await request('JoinRoom', { mode: target ? 'join' : 'create', display_name: 'B19',
        target_room_id: target, experiment_run_id: null });
      return view.room_id;
    },
    async ready() { await request('SetReady', { ready: true, lobby_generation: view.lobby_generation }); },
    async start() {
      await wait(() => view.players.length === 2 && view.players.every(p => p.ready));
      await request('StartBattle', { lobby_generation: view.lobby_generation });
    },
    async open() {
      await wait(() => view.phase === 'PlayerPhase');
      check(!stream && !worker && !inbox.length);
      revision ??= view.revision;
      stream = await session.openChat({
        onFrame(f) { inbox.push(f); },
        onClose(code) { releases++; if (code !== 'ENDED') ended = true; },
      });
    },
    async bind(role) {
      const bound = await next('bound');
      check(bound.role === role && bound.generation === generation + 1);
      generation = bound.generation;
      worker = new Worker('/noise/worker.mjs', { type: 'module' });
      await call('start', { instance: hello.server_instance_id, snapshot: view, bound });
    },
    async write(step) {
      const f = await call('write');
      check(f.kind === 'handshake' && f.step === step);
      await stream.send(f);
    },
    async read(step) {
      const f = await next('handshake');
      check(f.step === step);
      await call('receive', f);
    },
    digest() { return call('fingerprint'); },
    async send({ seq, digest, text }) {
      const f = seq === 1 ? await call('verify', digest) : await call('send', { kind: 'text', text });
      check(f.kind === 'record' && f.seq === seq && f.generation === generation);
      await stream.send(f);
      seals++;
      if (seq === 1) await call('confirmWritten');
      for (const status of ['queued', 'written']) {
        const ack = await next('relay');
        check(ack.seq === seq && ack.direction === f.direction && ack.status === status);
        const { released } = await call('relay', ack);
        check(released === (status === 'written'));
        if (released) written++; else queued++;
      }
    },
    async receive({ seq, text }) {
      const f = await next('record');
      check(f.seq === seq);
      const result = await call('receive', f);
      check(seq === 1 ? !result.entry : result.entry?.text === text);
      delivered++;
    },
    async sync() {
      const reply = await session.request(session.command('SyncState', view));
      check(reply.payload.reason === 'sync' && reply.payload.snapshot.revision === revision &&
        view.phase === 'PlayerPhase' && !ended && !inbox.length && releases === generation - Number(!!worker));
    },
    async finish(local) {
      if (local) stream.close();
      else check((await next('close')).reason === 'ENDED');
      await wait(() => releases === generation);
      check(!ended && !inbox.length && seals === written && seals === queued);
      check((await call('close')).code === 'ENDED');
      worker.terminate();
      worker = stream = undefined;
    },
    async leave(expected) {
      check(!worker && !stream && !ended && !inbox.length && releases === generation &&
        seals === expected && delivered === expected && written === expected && queued === expected);
      await request('LeaveRoom');
      session.disconnect();
      return releases;
    },
  };
}

export async function checkRooms(browser, origin) {
  let stage = 'connect';
  try {
    const peers = await Promise.all(Array.from({ length: 4 }, async () => {
      const page = await browser.newPage();
      await page.goto(origin);
      await page.evaluate(connect);
      return (key, arg) => page.evaluate(([key, arg]) => window.peer[key](arg), [key, arg]);
    }));
    const left = peers.slice(0, 2), right = peers.slice(2);
    const both = (pair, op, arg) => Promise.all(pair.map(run => run(op, arg)));
    const battle = async ([host, guest]) => {
      const id = await host('join', null);
      assert.ok(id && await guest('join', id) === id);
      await host('ready');
      await guest('ready');
      await host('start');
      return id;
    };
    const exchange = async (pair, seq, tag, digest) => {
      for (const i of [0, 1]) {
        const text = seq === 1 ? undefined : tag + '-' + i + '-' + seq;
        await Promise.all([pair[i]('send', { seq, text, digest }), pair[1-i]('receive', { seq, text })]);
      }
    };
    const bind = async (pair, tag) => {
      await Promise.all([pair[0]('bind', 'initiator'), pair[1]('bind', 'responder')]);
      for (const n of [1, 2, 3]) {
        await Promise.all([pair[(n-1)%2]('write', n), pair[n%2]('read', n)]);
      }
      const [a, b] = await both(pair, 'digest');
      assert.ok(/^[a-f0-9]{64}$/.test(a) && a === b);
      await exchange(pair, 1, tag, a);
      await exchange(pair, 2, tag);
      return a;
    };
    const finish = async (pair, side) => {
      await Promise.all([pair[side]('finish', true), pair[1-side]('finish', false)]);
      await both(peers, 'sync');
    };
    stage = 'two battles';
    const ids = await Promise.all([battle(left), battle(right)]);
    assert.ok(ids[0] !== ids[1]);
    stage = 'opposite seats waiting in separate rooms';
    await Promise.all([left[0]('open'), right[1]('open')]);
    await both([left[0], right[1]], 'sync');
    stage = 'two simultaneous bindings';
    await Promise.all([left[1]('open'), right[0]('open')]);
    const digests = await Promise.all([bind(left, 'left'), bind(right, 'right')]);
    assert.ok(digests[0] !== digests[1]);
    await both(peers, 'sync');
    stage = 'left host closes, right keeps sending';
    await finish(left, 0);
    await exchange(right, 3, 'right');
    stage = 'left reopens and verifies again';
    await both(left, 'open');
    const fresh = await bind(left, 'rebound');
    assert.ok(!digests.includes(fresh));
    stage = 'responder closes in each room';
    await finish(right, 1);
    await finish(left, 1);
    stage = 'all four leave';
    const releases = await Promise.all(peers.map((run, i) => run('leave', i < 2 ? 4 : 3)));
    assert.deepEqual(releases, [2, 2, 1, 1]);
  } catch {
    throw new Error('Two-room probe failed at ' + stage);
  }
}

export function checkReclaimed(lines) {
  const count = prefix => lines.filter(l => l.startsWith(prefix)).length;
  const sum = name => lines.reduce((n, line) =>
    n + Number(new RegExp('^event=chat_' + name + ' records=(\\d+)$').exec(line)?.[1] ?? 0), 0);
  assert.equal(count('event=chat_bound '), 3);
  assert.equal(count('event=chat_closed '), 3);
  assert.equal(count('event=room_decided '), 6); // Two ready requests and one start per room.
  assert.equal(sum('forwarded'), 14);
  assert.equal(sum('written'), 14);
  assert.equal(count('event=room_cleaned '), 2);
  assert.ok(!lines.some(l => /^event=chat_.*result=(full|closed|bad_frame)/.test(l)));
  const transports = lines.filter(l => l.startsWith('event=chat_transport '));
  assert.equal(transports.length, 6);
  let callbacks = 0;
  for (const line of transports) {
    const m = /^event=chat_transport accepted=(\d+) completed=(\d+) discarded=0 peak=\d+ full=0 records=(\d+) record_peak=\d+ record_callbacks=(\d+)$/.exec(line);
    assert.ok(m && m[1] === m[2] && m[3] === m[4]);
    callbacks += Number(m[4]);
  }
  assert.equal(callbacks, 14);
  const { reclaimed } = roomShutdown(lines, { initial: 0, rooms: 0, connections: 0, cache: 0 });
  console.log(JSON.stringify({ rooms: 2, players: 4, bindings: 3, closed: 3, workersReleased: 6,
    unexpectedDeliveries: 0, forwarded: 14, written: 14, callbacks, cleaned: 2, reclaimed }));
}
