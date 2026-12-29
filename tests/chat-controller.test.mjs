import test from 'node:test';
import assert from 'node:assert/strict';
import { createTacticsChatController } from '../web/chat/controller.mjs';
import {
  bindChat, canSendChat, chatStatus, markConfirmSent, prepareUserMessage,
  receiveChatContent, setFingerprint, verifyLocalFingerprint,
} from '../web/chat/model.mjs';

const BATTLE = '11111111-1111-4111-8111-111111111111';
const FP = 'a'.repeat(64);
const enc = value => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
const dec = value => JSON.parse(Buffer.from(value, 'base64').toString('utf8'));

function snapshot(round = 1) {
  return {
    scenario: 'normal', room_id: '22222222-2222-4222-8222-222222222222', battle_id: BATTLE,
    round, phase: 'PlayerPhase', experiment_run_id: null, viewer_player_id: '33333333-3333-4333-8333-333333333333',
    players: [
      { seat: 1, player_id: '33333333-3333-4333-8333-333333333333', connected: true },
      { seat: 2, player_id: '44444444-4444-4444-8444-444444444444', connected: true },
    ],
  };
}

class FakeWorker {
  constructor() {
    this.terminated = false;
    this.snapshot = null;
    this.state = null;
    this.step = 1;
    this.rejectSend = null;
  }

  terminate() { this.terminated = true; }

  finishHandshake() {
    this.state = setFingerprint(this.state, FP);
    this.step = 4;
  }

  frame(kind, fields, inner) {
    const base = {
      v: 1, kind, generation: this.state.generation, direction: this.state.outgoingDirection,
      ...fields,
    };
    if (inner !== undefined) base.data = enc(inner);
    return base;
  }

  handle({ op, arg }) {
    if (this.terminated) return { code: 'ENDED' };
    if (op === 'start') {
      this.snapshot = structuredClone(arg.snapshot);
      this.state = bindChat(null, arg.bound);
      return {};
    }
    if (!this.state) return { code: 'BAD_ORDER' };
    if (op === 'snapshot') { this.snapshot = structuredClone(arg); return {}; }
    if (op === 'relay') return { released: arg.kind === 'relay' && arg.status === 'written' };
    if (op === 'write' && this.step <= 3) {
      const step = this.step++;
      const frame = this.frame('handshake', { step });
      if (this.step === 4) this.finishHandshake();
      return frame;
    }
    if (op === 'fingerprint') {
      if (!this.state.fingerprint) return { code: 'BAD_ORDER' };
      return this.state.fingerprint;
    }
    if (op === 'receive') {
      const frame = arg;
      if (frame.generation !== this.state.generation) return { code: 'STALE' };
      if (frame.kind === 'handshake') {
        if (frame.step !== this.step) return { code: 'BAD_ORDER' };
        this.step += 1;
        if (this.step === 4) this.finishHandshake();
        return {};
      }
      if (frame.kind !== 'record') return { code: 'BAD_ORDER' };
      if (frame.seq < this.state.nextIncoming) return { code: 'DUPLICATE' };
      if (frame.seq !== this.state.nextIncoming) return { code: 'GAP' };
      const inner = dec(frame.data);
      const result = receiveChatContent(this.state, inner, this.snapshot);
      if (!result.ok && result.code !== 'EXPIRED') return { code: result.code };
      this.state = result.state;
      return { code: result.code, entry: result.entry, ready: canSendChat(this.state) };
    }
    if (op === 'verify' && this.state.fingerprint && !this.state.localVerified) {
      const result = verifyLocalFingerprint(this.state, arg);
      if (!result.ok) return { code: result.code };
      this.state = result.state;
      return this.frame('record', { seq: 1 }, result.confirm);
    }
    if (op === 'confirmWritten' && this.state.localVerified && !this.state.confirmSent) {
      this.state = markConfirmSent(this.state);
      return { ready: canSendChat(this.state) };
    }
    if (op === 'send') {
      if (this.rejectSend) return { code: this.rejectSend };
      const result = prepareUserMessage(this.state, arg, this.snapshot);
      if (!result.ok) return { code: result.code };
      this.state = result.state;
      return this.frame('record', { seq: result.plaintext.seq }, result.plaintext);
    }
    return { code: 'BAD_ORDER' };
  }

  postMessage(message) {
    queueMicrotask(() => {
      if (this.terminated) return;
      this.onmessage?.({ data: this.handle(message) });
    });
  }
}

class FakeStream {
  constructor() { this.sent = []; this.closed = 0; }
  send(frame) { this.sent.push(structuredClone(frame)); return Promise.resolve(); }
  close() { this.closed += 1; }
}

async function waitFor(check, message = 'condition was not met') {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > 1500) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

function harness({ role = 'initiator', snapshotAtOpen = snapshot(), options = {} } = {}) {
  let currentSnapshot = snapshotAtOpen;
  let callbacks = null;
  let stream = null;
  const worker = new FakeWorker();
  const view = {
    state: null, events: [], notices: [], resets: 0, calls: [],
    setState(next) { this.state = next; this.calls.push('setState'); },
    setEvents(next) { this.events = next; this.calls.push('setEvents'); },
    notice(code) { this.notices.push(code); this.calls.push('notice'); },
    reset() { this.resets += 1; this.calls.push('reset'); },
  };
  const controller = createTacticsChatController({
    openChat: async cb => {
      callbacks = cb;
      stream = new FakeStream();
      return stream;
    },
    canChat: () => true,
    getInstance: () => '55555555-5555-4555-8555-555555555555',
    getSnapshot: () => currentSnapshot,
    createWorker: () => worker,
    view,
    ...options,
  });
  const boundFrame = generation => ({ v: 1, kind: 'bound', generation, role });
  const recordFrame = (generation, direction, seq, inner) => ({
    v: 1, kind: 'record', generation, direction, seq, data: enc(inner),
  });
  const mech = {
    get callbacks() { return callbacks; },
    get stream() { return stream; },
    get worker() { return worker; },
    get snapshot() { return currentSnapshot; },
    set snapshot(value) { currentSnapshot = value; },
    emit(frame) { callbacks.onFrame(frame); },
    boundFrame, recordFrame,
  };
  return { controller, view, mech };
}

test('chat controller covers reject, pending cancel and open timeout', async () => {
  const h = harness({ options: { openTimeoutMs: 30 } });
  assert.equal(await h.controller.open(), true);
  assert.equal(h.view.state.pending, true);
  assert.equal(h.view.events[0].node, 'select');
  await h.controller.cancel();
  assert.equal(h.mech.stream.sent.at(-1).kind, 'cancel');
  assert.equal(h.view.state.error, 'CANCELLED');
  assert.equal(h.view.state.pending, undefined);

  // A late bound frame from the cancelled generation must be ignored.
  h.mech.emit(h.mech.boundFrame(1));
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(h.view.state.generation, 0);

  const h2 = harness({ options: { openTimeoutMs: 25 } });
  await h2.controller.open();
  await waitFor(() => h2.view.state.error === 'TIMEOUT');
  assert.equal(h2.mech.stream.sent.at(-1).kind, 'cancel');
  assert.equal(h2.view.events.at(-1).node, 'block');
  assert.equal(h2.view.events.at(-1).result, 'TIMEOUT');
  assert.equal(h2.mech.worker.terminated, false);
});

test('initiator handshake, verification, send, receive, duplicate and expired marker', async () => {
  const h = harness();
  assert.equal(await h.controller.open(), true);
  h.mech.emit(h.mech.boundFrame(7));
  await waitFor(() => h.mech.stream.sent.some(f => f.kind === 'handshake' && f.step === 1));
  assert.equal(h.view.state.generation, 7);
  assert.equal(h.view.events.some(e => e.node === 'handshake' && e.result === 'started'), true);

  h.mech.emit({
    v: 1, kind: 'handshake', generation: 7, direction: 'r2i', step: 2, data: 'AA==',
  });
  await waitFor(() => h.mech.stream.sent.some(f => f.kind === 'handshake' && f.step === 3));
  await waitFor(() => h.view.state.fingerprint === FP);
  assert.equal(chatStatus(h.view.state), 'verifying');
  assert.equal(h.view.events.some(e => e.node === 'derive' && e.result === 'ready'), true);
  assert.equal(h.view.events.some(e => e.node === 'verify' && e.result === 'pending'), true);

  // Fingerprint mismatch ends the session without ever sending a record.
  const mismatch = harness();
  await mismatch.controller.open();
  mismatch.mech.emit(mismatch.mech.boundFrame(8));
  await waitFor(() => mismatch.mech.stream.sent.some(f => f.kind === 'handshake' && f.step === 1));
  mismatch.mech.emit({ v: 1, kind: 'handshake', generation: 8, direction: 'r2i', step: 2, data: 'AA==' });
  await waitFor(() => mismatch.view.state.fingerprint === FP);
  assert.equal(await mismatch.controller.verify('deadbeef'), false);
  assert.equal(mismatch.view.state.error, 'AUTH_FAILED');
  assert.equal(mismatch.mech.stream.sent.some(f => f.kind === 'record'), false);
  assert.equal(mismatch.mech.stream.sent.at(-1).kind, 'close');
  assert.equal(mismatch.mech.stream.sent.at(-1).reason, 'AUTH_FAILED');
  assert.equal(mismatch.mech.worker.terminated, true);

  assert.equal(await h.controller.verify(FP), true);
  const confirm = h.mech.stream.sent.find(f => f.kind === 'record' && f.seq === 1);
  assert.ok(confirm);
  assert.equal(chatStatus(h.view.state), 'awaiting_peer');

  // Peer confirm unlocks only after local confirmation was written and peer confirm authenticated.
  h.mech.emit(h.mech.recordFrame(7, 'r2i', 1, {
    v: 1, generation: 7, direction: 'r2i', seq: 1, kind: 'confirm',
  }));
  await waitFor(() => chatStatus(h.view.state) === 'unlocked');
  assert.equal(h.view.events.filter(e => e.node === 'verify' && e.result === 'verified').length, 1);

  assert.equal(await h.controller.sendText('双端中文'), true);
  const record = h.mech.stream.sent.find(f => f.kind === 'record' && f.seq === 2);
  assert.equal(dec(record.data).text, '双端中文');
  assert.equal(record.direction, 'i2r');
  assert.equal(h.view.state.outgoingSeq, 2);
  assert.equal(h.view.events.some(e => e.node === 'encrypt' && e.result === 'sealed' && e.seq === 2), true);
  assert.equal(h.view.events.some(e => e.node === 'encrypt' && e.result === 'written' && e.seq === 2), true);
  assert.equal(h.view.events.some(e => e.node === 'encrypt' && e.seq === 1), false);

  h.mech.emit({
    v: 1, kind: 'relay', generation: 7, direction: 'i2r', seq: 2, status: 'queued',
  });
  h.mech.emit({
    v: 1, kind: 'relay', generation: 7, direction: 'i2r', seq: 2, status: 'written',
  });
  await waitFor(() => h.view.events.some(e => e.node === 'relay' && e.result === 'written'));
  assert.equal(h.view.events.filter(e => e.node === 'relay' && e.result === 'queued' && e.seq === 2).length, 1);

  // Incoming text is displayed once, and a duplicate is ignored with a notice.
  h.mech.emit(h.mech.recordFrame(7, 'r2i', 2, {
    v: 1, generation: 7, direction: 'r2i', seq: 2, kind: 'text', text: '队友回复',
  }));
  await waitFor(() => h.view.state.history.length === 1);
  assert.equal(h.view.state.history[0].text, '队友回复');
  assert.equal(h.view.state.nextIncoming, 3);
  assert.equal(h.view.events.some(e => e.node === 'deliver' && e.seq === 2), true);
  h.mech.emit(h.mech.recordFrame(7, 'r2i', 2, {
    v: 1, generation: 7, direction: 'r2i', seq: 2, kind: 'text', text: '队友回复',
  }));
  await waitFor(() => h.view.notices.includes('DUPLICATE'));
  assert.equal(h.view.state.history.length, 1);
  assert.equal(h.view.state.nextIncoming, 3);

  // Marker from an older round is authenticated, consumes its sequence, but is not displayed.
  h.mech.snapshot = snapshot(2);
  h.mech.emit(h.mech.recordFrame(7, 'r2i', 3, {
    v: 1, generation: 7, direction: 'r2i', seq: 3, kind: 'marker', battle_id: BATTLE, round: 1, mark: 'focus',
  }));
  await waitFor(() => h.view.notices.includes('EXPIRED'));
  assert.equal(h.view.state.history.length, 1);
  assert.equal(h.view.state.nextIncoming, 4);
  assert.equal(h.view.events.some(e => e.node === 'block' && e.result === 'EXPIRED'), true);

  // Snapshot update before sending a marker: the current round is used inside the ciphertext.
  assert.equal(await h.controller.sendMarker('heal'), true);
  const marker = h.mech.stream.sent.find(f => f.kind === 'record' && f.seq === 3);
  const inner = dec(marker.data);
  assert.deepEqual([inner.kind, inner.round, inner.mark], ['marker', 2, 'heal']);

  // Server-side limit closes the current generation and preserves game connection.
  h.mech.emit({ v: 1, kind: 'close', generation: 7, reason: 'LIMIT' });
  await waitFor(() => h.view.state.error === 'LIMIT');
  assert.equal(h.view.state.ended, true);
  assert.equal(h.view.state.generation, 0);
  assert.equal(h.mech.worker.terminated, true);
  assert.equal(h.view.events.some(e => e.node === 'block' && e.result === 'LIMIT'), true);
});

test('responder handshake and local LIMIT notice preserve the session', async () => {
  const h = harness({ role: 'responder' });
  await h.controller.open();
  h.mech.emit({ v: 1, kind: 'bound', generation: 9, role: 'responder' });
  await waitFor(() => h.view.state.generation === 9);
  // Responder waits for initiator step 1 and then sends step 2.
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.mech.stream.sent.some(f => f.kind === 'handshake'), false);
  h.mech.emit({ v: 1, kind: 'handshake', generation: 9, direction: 'i2r', step: 1, data: 'AA==' });
  await waitFor(() => h.mech.stream.sent.some(f => f.kind === 'handshake' && f.step === 2));
  h.mech.emit({ v: 1, kind: 'handshake', generation: 9, direction: 'i2r', step: 3, data: 'AA==' });
  await waitFor(() => h.view.state.fingerprint === FP);

  await h.controller.verify(FP);
  h.mech.emit(h.mech.recordFrame(9, 'i2r', 1, {
    v: 1, generation: 9, direction: 'i2r', seq: 1, kind: 'confirm',
  }));
  await waitFor(() => chatStatus(h.view.state) === 'unlocked');

  h.mech.worker.rejectSend = 'LIMIT';
  assert.equal(await h.controller.sendText('被限流'), false);
  assert.equal(h.view.notices.at(-1), 'LIMIT');
  // State and the block event are published before the notice, so a UI render
  // triggered by publish cannot wipe the "not sent" warning.
  assert.deepEqual(h.view.calls.slice(-3), ['setState', 'setEvents', 'notice']);
  assert.equal(h.view.state.error, null);
  assert.equal(h.view.state.ended, false);
  assert.equal(h.view.events.at(-1).node, 'block');
  assert.equal(h.view.events.at(-1).result, 'LIMIT');

  h.mech.worker.rejectSend = null;
  assert.equal(await h.controller.sendText('恢复后发送'), true);
  assert.equal(h.mech.stream.sent.filter(f => f.kind === 'record').length, 2); // confirm + recovered message
});

test('lifecycle reset closes the stream, terminates the Worker and clears state', async () => {
  const h = harness();
  await h.controller.open();
  h.mech.emit(h.mech.boundFrame(3));
  await waitFor(() => h.mech.stream.sent.some(f => f.kind === 'handshake'));
  h.controller.lifecycleReset();
  assert.equal(h.mech.stream.closed, 1);
  assert.equal(h.mech.worker.terminated, true);
  assert.equal(h.view.resets, 1);
  assert.equal(h.controller.getState().generation, 0);
  assert.deepEqual(h.controller.getEvents(), []);
  // A late frame from the old stream cannot resurrect it.
  h.mech.emit({ v: 1, kind: 'bound', generation: 4, role: 'initiator' });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(h.controller.getState().generation, 0);
});
