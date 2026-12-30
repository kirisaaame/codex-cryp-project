// A's live checks for a checkout containing both room and transport wiring.
// Only counts and fixed stage names may leave this process. No browser traces.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout, ...flags] = process.argv.slice(2);
const rooms = flags.length === 1 && flags[0] === '--rooms';
if (!checkout || checkout.startsWith('--') || (!rooms && flags.some(f => !['--abort', '--relay'].includes(f))) ||
    new Set(flags).size !== flags.length) {
  throw new Error('Usage: node tests/a-acceptance/chat-live.mjs <checkout> [--rooms | --relay [--abort] | --abort]');
}
const abort = flags.includes('--abort'), relay = flags.includes('--relay');
// With receipt feedback, send past 16 total records per direction in legal bursts.
const perSide = relay ? 18 : 8;
process.chdir(resolve(checkout));
const local = file => import(pathToFileURL(resolve(file)));
const { requestPath, serveAsset } = await local('server/assets.mjs');
const { origin, serveHttps } = await local('server/loopback-https.mjs');
const { withFirefox } = await local('prototypes/quic-echo/firefox.mjs');
const { startRoom } = await local('tests/s6/room-process.mjs');

const assets = new Map();
for (const [name, path] of [
  ['worker.mjs', 'prototypes/chat-noise/worker.mjs'],
  ['chat_noise.js', 'target/b19/pkg/chat_noise.js'],
  ['chat_noise_bg.wasm', 'target/b19/pkg/chat_noise_bg.wasm'],
]) assets.set('/noise/' + name, await readFile(path));

const stop = await serveHttps((req, res) => {
  const path = requestPath(req, res);
  if (!path) return;
  if (path === '/') return res.writeHead(200, { 'Content-Type':'text/html' }).end('<!doctype html><title>A</title>');
  if (!assets.has(path)) return serveAsset(req, res, path);
  if (path.endsWith('/worker.mjs')) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'");
  }
  res.writeHead(200, { 'Content-Type':path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' });
  res.end(assets.get(path));
});

async function connect({ relay, perSide }) {
  const { createSession } = await import('/transport/session.mjs');
  const { openWebTransport } = await import('/transport/webtransport.mjs');
  let view, stream, worker, generation, closed, chatClosed = false, pending = 0, peak = 0;
  let writes = 0, writePeak = 0, queued = 0, written = 0;
  const inbox = [], receipts = [];
  // Count pending record sends, not the private transport/QUIC queue.
  const sendRecord = frame => {
    const sent = stream.send(frame);
    writePeak = Math.max(writePeak, ++writes);
    peak = Math.max(peak, ++pending);
    return sent.finally(() => { writes--; });
  };
  const session = createSession(openWebTransport, {
    chat:true, onMessage(m) { if (m.payload.snapshot) view = m.payload.snapshot; },
    onActivity() {}, onClose() { closed = true; }, onError() { closed = true; },
  });
  const hello = await session.connect();
  const check = ok => { if (!ok) throw new Error('unexpected observation'); };
  const until = async fn => {
    const start = performance.now();
    while (!fn()) {
      check(!closed && performance.now() - start < 8000);
      await new Promise(done => setTimeout(done, 10));
    }
  };
  const request = async (kind, payload) => {
    const reply = await session.request(session.command(kind, view, payload));
    check(reply.payload.status === 'applied');
  };
  async function next(kind) {
    await until(() => inbox.length > 0);
    const frame = inbox.shift();
    check(frame.kind === kind);
    return frame;
  }
  async function call(op, arg) {
    const result = await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error('worker timeout')), 8000);
      worker.onmessage = e => { clearTimeout(timer); done(e.data); };
      worker.onerror = () => { clearTimeout(timer); fail(new Error('worker failed')); };
      worker.postMessage({ op, arg });
    });
    check(!result.code);
    return result;
  }
  let released = 0;
  async function passReceipt(ack) {
    if (!relay) return;
    // One outstanding Worker request at a time, in the order the relay frames arrived.
    const result = await call('relay', ack);
    check(result.released === (ack.status === 'written'));
    if (result.released) released++;
  }
  window.probe = {
    async join(target) {
      await request('JoinRoom', { mode:target ? 'join':'create', display_name:'A',
        target_room_id:target, experiment_run_id:null });
      return view.room_id;
    },
    async ready() { await request('SetReady', { ready:true, lobby_generation:view.lobby_generation }); },
    async start() {
      await until(() => view.players.length === 2 && view.players.every(p => p.ready));
      await request('StartBattle', { lobby_generation:view.lobby_generation });
    },
    async open() {
      await until(() => view.phase === 'PlayerPhase');
      stream = await session.openChat({
        onFrame(f) {
          if (f.kind === 'relay') {
            if (f.status === 'written') { pending--; written++; }
            if (f.status === 'queued') queued++;
            receipts.push(f);
          } else inbox.push(f);
        },
        onClose() { chatClosed = true; },
      });
      const bound = await next('bound');
      generation = bound.generation;
      worker = new Worker('/noise/worker.mjs', { type:'module' });
      await call('start', { instance:hello.server_instance_id, snapshot:view, bound });
      return bound.role;
    },
    async step(n) {
      const f = await call('write');
      check(f.kind === 'handshake' && f.step === n);
      await stream.send(f);
    },
    async accept(n) {
      const f = await next('handshake');
      check(f.step === n);
      await call('receive', f);
    },
    digest() { return call('fingerprint'); },
    async send({ seq, digest, mark }) {
      const f = seq === 1 ? await call('verify', digest) : await call('send', mark ?
        { kind:'marker', mark } : { kind:'text', text:'双端联调' + seq });
      check(f.kind === 'record' && f.seq === seq);
      await sendRecord(f);
      await until(() => receipts.length >= 2);
      for (const status of ['queued','written']) {
        const ack = receipts.shift();
        check(ack.status === status && ack.generation === f.generation &&
          ack.direction === f.direction && ack.seq === seq);
        await passReceipt(ack);
      }
      if (seq === 1) await call('confirmWritten');
    },
    async receive({ seq, mark }) {
      const f = await next('record');
      check(f.seq === seq);
      const r = await call('receive', f);
      if (seq > 1) check(mark ? r.entry?.mark === mark : r.entry?.text === '双端联调' + seq);
    },
    async burst(first) {
      const batch = [];
      for (let seq = first; seq < first + 5; seq++) {
        const f = await call('send', { kind:'text', text:'双端联调' + seq });
        check(f.kind === 'record' && f.seq === seq);
        batch.push(f);
      }
      // Submit a single legal burst. Count unacknowledged records, not
      // private QUIC buffer slots or plaintext seen by the room.
      await Promise.all(batch.map(sendRecord));
      await until(() => receipts.length >= batch.length * 2);
      for (const f of batch) {
        const pair = receipts.filter(r => r.seq === f.seq);
        check(pair.length === 2 && pair[0].status === 'queued' && pair[1].status === 'written' &&
          pair.every(r => r.generation === f.generation && r.direction === f.direction));
      }
      check(receipts.length === batch.length * 2 && pending === 0);
      for (const ack of receipts) await passReceipt(ack);
      receipts.length = 0;
    },
    async play() {
      const card = view.self_hand.find(c => ['spark_strike','iron_guard','heavy_pulse'].includes(c.definition_id)) ??
        view.self_hand[0];
      const self = ['iron_guard','field_mend'].includes(card.definition_id);
      await request('PlayCard', { card_instance_id:card.card_instance_id, target:self ?
        { kind:'self', entity_id:view.viewer_player_id } : { kind:'enemy', entity_id:view.enemy.entity_id } });
    },
    async checkRevision(revision) {
      await until(() => view.revision >= revision);
      check(view.revision === revision);
      return view.revision;
    },
    revision() { return view.revision; },
    drop() { stream.close(); },
    async observePeerClose() {
      const start = performance.now();
      while (!chatClosed && !inbox.length && performance.now() - start < 8000) {
        check(!closed);
        await new Promise(done => setTimeout(done, 20));
      }
      if (inbox.length) {
        const f = inbox.shift();
        check(f.kind === 'close' && f.reason === 'ENDED' && f.generation === generation);
        return 'close';
      }
      return chatClosed ? 'stream' : 'none';
    },
    async sync(revision) {
      const reply = await session.request(session.command('SyncState', view));
      check(reply.type === 'StateUpdate' && reply.payload.reason === 'sync' &&
        reply.payload.snapshot?.revision === revision);
    },
    finish(allowChatClose) {
      check(!closed && (allowChatClose || !chatClosed) && pending === 0 && !inbox.length && !receipts.length);
      check(writes === 0 && queued === perSide && written === perSide);
      check(released === (relay ? perSide : 0));
      worker.terminate();
      session.disconnect();
      return { peak, writePeak, queued, written, released };
    },
  };
}

let stage = 'room', room, observations;
function requireThat(ok) { if (!ok) throw new Error('check failed'); }
async function checkLive() {
  await withFirefox(async browser => {
    stage = 'open contexts';
    const pages = await Promise.all([1,2].map(async () => {
      const page = await browser.newPage();
      await page.goto(origin);
      await page.evaluate(connect, { relay, perSide });
      return (method, arg) => page.evaluate(([key, value]) => window.probe[key](value), [method, arg]);
    }));
    const [a,b] = pages;
    const both = (method, arg) => Promise.all(pages.map(run => run(method, arg)));
    stage = 'join';
    await b('join', await a('join', null));
    stage = 'ready';
    await a('ready');
    await b('ready');
    stage = 'battle';
    await a('start');
    const revision = await a('revision');
    await both('checkRevision', revision);
    stage = 'bind';
    const roles = await both('open');
    requireThat(roles[0] === 'initiator' && roles[1] === 'responder');
    for (const n of [1,2,3]) {
      stage = 'handshake ' + n;
      await Promise.all([pages[(n-1)%2]('step',n), pages[n%2]('accept',n)]);
    }
    stage = 'compare';
    const [left, right] = await both('digest');
    requireThat(/^[a-f0-9]{64}$/.test(left) && left === right);
    // The test channel compares the fingerprints. All handshake and record
    // frames travel on the two real WebTransport connections.
    for (const seq of [1,2,3]) {
      for (const i of [0,1]) {
        stage = 'record ' + seq + '/' + i;
        const mark = seq === 3 ? ['focus','heal'][i] : undefined;
        const jobs = [pages[i]('send', { seq, mark, digest:seq === 1 ? left : undefined }),
          pages[1-i]('receive', { seq, mark })];
        if (seq === 3 && i === 0) jobs.push(both('play'));
        await Promise.all(jobs);
        await both('checkRevision', revision + (seq === 3 ? 2 : 0));
      }
    }
    for (let first = 4; first <= perSide; first += 5) {
      // Keep the previous batch outside the rolling one-second limit at both ends.
      await new Promise(done => setTimeout(done, 1100));
      for (const i of [0,1]) {
        stage = 'burst ' + first + '/' + i;
        const receiving = async () => {
          for (let seq = first; seq < first + 5; seq++) await pages[1-i]('receive', { seq });
        };
        await Promise.all([pages[i]('burst', first), receiving()]);
        await both('checkRevision', revision + 2);
      }
    }
    let closure;
    if (abort) {
      stage = 'abort chat only';
      await a('drop');
      const peer = await b('observePeerClose');
      stage = 'sync after abort';
      await both('sync', revision + 2);
      closure = { peer, observationLimitMs:8000, syncs:2 };
    }
    stage = 'complete';
    const peaks = await both('finish', abort);
    observations = { directions:2, handshakeSteps:3, records:2 * perSide, revisionDelta:2,
      workerReleases:relay ? peaks.map(p => p.released) : undefined,
      clientUnacknowledgedPeak:peaks.map(p => p.peak),
      clientPendingWritePeak:peaks.map(p => p.writePeak),
      queuedReceipts:peaks.map(p => p.queued), writtenReceipts:peaks.map(p => p.written), closure };
  });
  stage = 'shutdown';
  const report = await room.stop();
  room = undefined;
  stage = 'room counters';
  const sum = event => report.lines.reduce((count, line) =>
    count + Number(new RegExp('^event=chat_' + event + ' records=(\\d+)$').exec(line)?.[1] || 0), 0);
  const forwarded = sum('forwarded'), written = sum('written');
  requireThat(forwarded === observations.records && written === observations.records);
  requireThat(!report.lines.some(l => /^event=chat_.*result=(full|closed|bad_frame)/.test(l)));
  // These are actor-side observations only. Neither queue length nor
  // transport callbacks discarded before they reach the actor are observable here.
  let outstanding = 0, roomPeak = 0;
  for (const line of report.lines) {
    const row = /^event=chat_(forwarded|written) records=(\d+)$/.exec(line);
    if (!row) continue;
    outstanding += Number(row[2]) * (row[1] === 'forwarded' ? 1 : -1);
    requireThat(outstanding >= 0);
    roomPeak = Math.max(roomPeak, outstanding);
  }
  requireThat(outstanding === 0 && roomPeak > 0);
  // Before binding there are two joins, two ready requests and one start.
  // Later only the two plays and (for --abort) two syncs enter the game actor.
  const boundAt = report.lines.findIndex(l => /^event=chat_bound /.test(l));
  requireThat(boundAt >= 0);
  const game = lines => {
    const count = tag => lines.filter(l => l.startsWith('event=room_' + tag + ' ')).length;
    return { enqueued:count('enqueued'), dequeued:count('dequeued'), decided:count('decided') };
  };
  const before = game(report.lines.slice(0, boundAt));
  const during = game(report.lines.slice(boundAt));
  console.log(JSON.stringify({ ...observations, forwarded, written, roomPeak, before, during }));
  stage = 'game actor isolation';
  requireThat(before.enqueued === 5 && before.dequeued === 5 && before.decided === 3);
  requireThat(during.enqueued === (abort ? 4 : 2) && during.dequeued === during.enqueued && during.decided === 2);
  if (abort && observations.closure.peer !== 'close') {
    stage = 'no matching peer close frame within 8s';
    requireThat(false);
  }
}

try {
  room = await startRoom(process.cwd());
  if (rooms) {
    stage = 'four endpoints';
    const { observePair, verifyPair } = await import('./chat-pair.mjs');
    const { checkRooms, checkReclaimed } = await local('tests/b19/two-rooms.mjs');
    let peers;
    await withFirefox(async browser => { peers = await observePair(browser, origin, checkRooms); });
    stage = 'two-room shutdown';
    const { lines } = await room.stop();
    room = undefined;
    stage = 'two-room counts';
    const summary = verifyPair(peers, lines);
    checkReclaimed(lines);
    console.log(JSON.stringify(summary));
  } else {
    await checkLive();
  }
} catch {
  console.error('Chat verification failed at ' + stage);
  process.exitCode = 1;
} finally {
  try { await room?.stop(); } catch { process.exitCode = 1; }
  await stop();
}
