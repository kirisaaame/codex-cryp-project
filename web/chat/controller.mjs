import {
  bindChat, canSendChat, chatEvent, createChatState, endChat,
  markConfirmSent, prepareUserMessage, setFingerprint, verifyLocalFingerprint,
} from './model.mjs';

const KNOWN_CODES = new Set([
  'UNSUPPORTED', 'NOT_ELIGIBLE', 'ALREADY_OPEN', 'CANCELLED', 'TIMEOUT', 'ENDED',
  'BAD_FRAME', 'BAD_ORDER', 'HANDSHAKE_FAILED', 'UNVERIFIED', 'STALE', 'DUPLICATE',
  'GAP', 'AUTH_FAILED', 'INVALID_CONTENT', 'EXPIRED', 'LIMIT',
]);
const CLOSE_REASONS = new Set([
  'CANCELLED', 'TIMEOUT', 'BAD_FRAME', 'BAD_ORDER', 'STALE', 'GAP', 'LIMIT',
  'HANDSHAKE_FAILED', 'UNVERIFIED', 'AUTH_FAILED', 'INVALID_CONTENT', 'ENDED',
]);

function normalizeCode(code, fallback = 'ENDED') {
  return KNOWN_CODES.has(code) ? code : fallback;
}

function snapshotBinding(snapshot) {
  if (!snapshot) return '';
  const players = Array.isArray(snapshot.players)
    ? snapshot.players.map(p => [p.seat, p.player_id, p.connected]).sort((a, b) => a[0] - b[0])
    : [];
  return JSON.stringify([snapshot.room_id ?? null, snapshot.battle_id ?? null, snapshot.scenario ?? null, players]);
}

// Formal page adapter: one Worker per binding, one serialized queue for Worker
// calls and one serialized queue for frames read from the second stream. The
// controller owns UI-safe model state and sanitized events; it never exposes
// plaintext in events or allows a fallback to plaintext.
export function createTacticsChatController({
  openChat,
  canChat = () => true,
  getInstance = () => null,
  getSnapshot = () => null,
  createWorker = () => new Worker('/noise/worker.mjs', { type: 'module' }),
  view = {},
  available = true,
  openTimeoutMs = 30000,
  handshakeTimeoutMs = 15000,
  verifyTimeoutMs = 120000,
  workerTimeoutMs = 10000,
  graceMs = 2000,
} = {}) {
  let uiState = { ...createChatState(), available };
  let events = [];
  let activeToken = 0;
  let tokenSeq = 0;
  let stream = null;
  let streamPromise = null;
  let bound = null;
  let bindingKey = '';
  let worker = null;
  let workerChain = Promise.resolve();
  let frameChain = Promise.resolve();
  let phaseTimer = null;
  let graceTimer = null;
  let fingerprintReady = false;
  let verifiedEmitted = false;
  let relaySeen = new Set();

  function clearTimer() {
    clearTimeout(phaseTimer);
    phaseTimer = null;
  }

  function startTimer(ms, handler) {
    clearTimer();
    phaseTimer = setTimeout(handler, ms);
  }

  function notice(code) {
    view.notice?.(code ?? '');
  }

  function publish() {
    view.setState?.({ ...uiState, available });
    view.setEvents?.(events);
  }

  function aliasFor(direction) {
    return direction === bound?.outgoingDirection ? 'C1' : 'C2';
  }

  function pushEvent(fields) {
    try {
      events.push(chatEvent({ alias: 'C1', ...fields }));
      if (events.length > 512) events = events.slice(-512);
    } catch {
      // Unknown or malformed observation: never render it.
    }
  }

  function emitMessage(node, source, result, direction, seq) {
    pushEvent({
      alias: aliasFor(direction), node, source, result, direction, seq,
    });
  }

  function finishSession(code, {
    notifyPeer = false, source = 'client', blockEvent = null, keepEvents = false,
  } = {}) {
    const normalized = normalizeCode(code, 'ENDED');
    const hadBound = bound;
    const s = stream;
    const token = activeToken;
    if (!token) return;
    activeToken = 0;
    clearTimer();
    clearTimeout(graceTimer);
    graceTimer = null;
    stream = null;
    streamPromise = null;
    bound = null;
    bindingKey = '';
    fingerprintReady = false;
    verifiedEmitted = false;
    relaySeen = new Set();
    terminateWorker();
    const failureEvents = keepEvents ? events : [];
    if (blockEvent) {
      events = [...failureEvents, blockEvent];
    } else if (normalized !== 'ENDED') {
      const fields = { alias: 'C1', node: 'block', source, result: normalized };
      try { events = [...failureEvents, chatEvent(fields)]; } catch { events = failureEvents; }
    } else {
      events = [];
    }
    if (notifyPeer && s) {
      try {
        if (hadBound) {
          const reason = CLOSE_REASONS.has(normalized) ? normalized : 'ENDED';
          void Promise.resolve(s.send({ v: 1, kind: 'close', generation: hadBound.generation, reason })).catch(() => {});
        } else {
          void Promise.resolve(s.send({ v: 1, kind: 'cancel' })).catch(() => {});
        }
        graceTimer = setTimeout(() => { try { s.close(); } catch { /* closed */ } }, graceMs);
      } catch {
        try { s.close(); } catch { /* closed */ }
      }
    } else if (s && token && source !== 'server') {
      // Local cleanup after reject/replace: close promptly so the server can
      // reclaim the application or binding.
      try { s.close(); } catch { /* closed */ }
    }
    uiState = endChat(uiState, normalized);
    notice('');
    publish();
  }

  function terminateWorker() {
    if (worker) {
      try {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      } catch { /* already gone */ }
    }
    worker = null;
    workerChain = Promise.resolve();
  }

  function callWorker(op, arg) {
    if (!worker) return Promise.resolve({ code: 'ENDED' });
    const w = worker, token = activeToken;
    const run = workerChain.then(() => new Promise(resolve => {
      if (activeToken !== token || w !== worker) { resolve({ code: 'ENDED' }); return; }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        w.onmessage = null;
        w.onerror = null;
        resolve({ code: 'TIMEOUT' });
      }, workerTimeoutMs);
      const done = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        w.onmessage = null;
        w.onerror = null;
        resolve(result);
      };
      w.onmessage = event => done(event.data);
      w.onerror = () => done({ code: fingerprintReady ? 'AUTH_FAILED' : 'HANDSHAKE_FAILED' });
      try { w.postMessage({ op, arg }); }
      catch { done({ code: fingerprintReady ? 'AUTH_FAILED' : 'HANDSHAKE_FAILED' }); }
    }));
    workerChain = run.catch(() => {});
    return run;
  }

  async function sendFrame(token, frame) {
    const s = stream ?? await streamPromise;
    if (activeToken !== token || !s) throw new Error('ENDED');
    return s.send(frame);
  }

  function queueFrame(token, frame) {
    frameChain = frameChain.then(async () => {
      if (activeToken !== token) return;
      await processFrame(token, frame);
    }).catch(error => {
      if (activeToken !== token) return;
      finishSession(normalizeCode(error?.message, 'BAD_FRAME'), { notifyPeer: true, source: 'client' });
    });
  }

  async function processFrame(token, frame) {
    if (!frame || typeof frame !== 'object') return;
    switch (frame.kind) {
      case 'bound': return onBound(token, frame);
      case 'reject': return finishSession(frame.reason, { notifyPeer: false, source: 'server' });
      case 'handshake': return onHandshake(token, frame);
      case 'record': return onRecord(token, frame);
      case 'relay': return onRelay(token, frame);
      case 'close': {
        if (!bound || frame.generation !== bound.generation) return;
        return finishSession(frame.reason, { notifyPeer: false, source: 'server' });
      }
      default: return finishSession('BAD_FRAME', { notifyPeer: true, source: 'client' });
    }
  }

  async function onBound(token, frame) {
    if (bound) return finishSession('BAD_ORDER', { notifyPeer: true, source: 'client' });
    let next;
    try {
      next = bindChat(null, { generation: frame.generation, role: frame.role });
    } catch {
      return finishSession('BAD_FRAME', { notifyPeer: true, source: 'client' });
    }
    if (!bindingKey) bindingKey = snapshotBinding(getSnapshot());
    bound = {
      generation: next.generation,
      role: next.role,
      outgoingDirection: next.outgoingDirection,
      incomingDirection: next.incomingDirection,
    };
    uiState = { ...next, available, pending: false };
    clearTimer();
    events = [];
    pushEvent({ node: 'select', source: 'client', result: 'tactics' });
    pushEvent({ node: 'handshake', source: 'client', result: 'started' });
    publish();
    startTimer(handshakeTimeoutMs, () => {
      finishSession('TIMEOUT', { notifyPeer: true, source: 'client' });
    });
    try {
      worker = createWorker();
      workerChain = Promise.resolve();
      const started = await callWorker('start', {
        instance: getInstance(), snapshot: getSnapshot(), bound: frame,
      });
      if (activeToken !== token) return;
      if (started?.code) {
        return finishSession(started.code, { notifyPeer: true, source: 'client' });
      }
      if (bound.role === 'initiator') await sendHandshakeStep(token);
    } catch (error) {
      if (activeToken === token) {
        finishSession(normalizeCode(error?.message, 'HANDSHAKE_FAILED'), { notifyPeer: true, source: 'client' });
      }
    }
  }

  async function sendHandshakeStep(token) {
    const result = await callWorker('write');
    if (activeToken !== token) return;
    if (result?.code) return finishSession(result.code, { notifyPeer: true, source: 'client' });
    if (result?.kind !== 'handshake' || result.generation !== bound?.generation) {
      return finishSession('BAD_FRAME', { notifyPeer: true, source: 'client' });
    }
    try {
      await sendFrame(token, result);
    } catch (error) {
      if (activeToken === token) {
        finishSession(normalizeCode(error?.message, 'ENDED'), { notifyPeer: true, source: 'client' });
      }
      return;
    }
    if (activeToken !== token) return;
    if (bound.role === 'initiator' && result.step === 3) await retrieveFingerprint(token);
  }

  async function onHandshake(token, frame) {
    if (!bound) return finishSession('BAD_ORDER', { notifyPeer: true, source: 'client' });
    if (frame.generation !== bound.generation) return;
    if (bound.role === 'initiator' && frame.direction !== 'r2i') {
      return finishSession('BAD_ORDER', { notifyPeer: true, source: 'client' });
    }
    if (bound.role === 'responder' && frame.direction !== 'i2r') {
      return finishSession('BAD_ORDER', { notifyPeer: true, source: 'client' });
    }
    const result = await callWorker('receive', frame);
    if (activeToken !== token) return;
    if (result?.code) return finishSession(result.code, { notifyPeer: true, source: 'client' });
    if (frame.step === 3 && bound.role === 'responder') await retrieveFingerprint(token);
    else if (frame.step === 1 && bound.role === 'responder') await sendHandshakeStep(token);
    else if (frame.step === 2 && bound.role === 'initiator') await sendHandshakeStep(token);
  }

  async function retrieveFingerprint(token) {
    const result = await callWorker('fingerprint');
    if (activeToken !== token) return;
    if (result?.code) return finishSession(result.code, { notifyPeer: true, source: 'client' });
    if (typeof result !== 'string' || !result) {
      return finishSession('HANDSHAKE_FAILED', { notifyPeer: true, source: 'client' });
    }
    completeHandshake(result);
  }

  function completeHandshake(fingerprint) {
    if (fingerprintReady) return;
    fingerprintReady = true;
    clearTimer();
    uiState = { ...setFingerprint(uiState, fingerprint), available, pending: false };
    pushEvent({ node: 'derive', source: 'client', result: 'ready' });
    pushEvent({ node: 'verify', source: 'client', result: 'pending' });
    publish();
    startTimer(verifyTimeoutMs, () => {
      finishSession('TIMEOUT', { notifyPeer: true, source: 'client' });
    });
  }

  function checkVerified() {
    if (!bound || verifiedEmitted) return;
    if (!uiState.localVerified || !uiState.peerConfirmed || !uiState.confirmSent) return;
    verifiedEmitted = true;
    clearTimer();
    pushEvent({ node: 'verify', source: 'client', result: 'verified' });
    publish();
  }

  async function verify(input) {
    const token = activeToken;
    if (!token || !bound || !fingerprintReady || !worker) return false;
    const checked = verifyLocalFingerprint(uiState, input);
    if (!checked.ok) {
      finishSession(checked.code, { notifyPeer: true, source: 'client' });
      return false;
    }
    const record = await callWorker('verify', input);
    if (activeToken !== token) return false;
    if (record?.code) {
      finishSession(record.code, { notifyPeer: true, source: 'client' });
      return false;
    }
    if (record?.kind !== 'record' || record.seq !== 1) {
      finishSession('BAD_FRAME', { notifyPeer: true, source: 'client' });
      return false;
    }
    uiState = { ...checked.state, available };
    publish();
    try {
      await sendFrame(token, record);
    } catch (error) {
      if (activeToken === token) {
        finishSession(normalizeCode(error?.message, 'ENDED'), { notifyPeer: true, source: 'client' });
      }
      return false;
    }
    if (activeToken !== token) return false;
    const written = await callWorker('confirmWritten');
    if (activeToken !== token) return false;
    if (written?.code) {
      finishSession(written.code, { notifyPeer: true, source: 'client' });
      return false;
    }
    // The encrypted confirmation is now written locally. Only this transition
    // unlocks user messages; no local write alone is treated as peer receipt.
    uiState = { ...markConfirmSent(uiState), available };
    publish();
    checkVerified();
    return true;
  }

  async function refreshSnapshot(token) {
    const snapshot = getSnapshot();
    if (snapshot) {
      const result = await callWorker('snapshot', snapshot);
      if (activeToken !== token) return false;
      if (result?.code) return false;
    }
    return true;
  }

  async function sendMessage(input) {
    const token = activeToken;
    if (!token || !bound || !worker) return false;
    if (!canSendChat(uiState)) {
      notice('UNVERIFIED');
      return false;
    }
    if (!(await refreshSnapshot(token))) {
      if (activeToken === token) notice('ENDED');
      return false;
    }
    const snapshot = getSnapshot();
    const prepared = prepareUserMessage(uiState, input, snapshot);
    if (!prepared.ok) {
      notice(prepared.code);
      return false;
    }
    const record = await callWorker('send', input);
    if (activeToken !== token) return false;
    if (record?.code) {
      if (record.code === 'LIMIT' || record.code === 'INVALID_CONTENT' || record.code === 'UNVERIFIED') {
        pushEvent({ node: 'block', source: 'sender', result: record.code });
        publish();
        notice(record.code);
        return false;
      }
      finishSession(record.code, { notifyPeer: true, source: 'client' });
      return false;
    }
    if (record?.kind !== 'record' || record.generation !== bound?.generation) {
      finishSession('BAD_FRAME', { notifyPeer: true, source: 'client' });
      return false;
    }
    const next = prepareUserMessage(uiState, input, snapshot);
    if (!next.ok || next.state.outgoingSeq !== record.seq) {
      finishSession('BAD_ORDER', { notifyPeer: true, source: 'client' });
      return false;
    }
    uiState = { ...next.state, available };
    publish();
    emitMessage('encrypt', 'sender', 'sealed', record.direction, record.seq);
    publish();
    try {
      await sendFrame(token, record);
    } catch (error) {
      if (activeToken !== token) return false;
      const code = normalizeCode(error?.message, 'ENDED');
      if (code === 'LIMIT') {
        pushEvent({ node: 'block', source: 'sender', result: 'LIMIT' });
        publish();
        notice('LIMIT');
        return false;
      }
      finishSession(code, { notifyPeer: true, source: 'client' });
      return false;
    }
    if (activeToken !== token) return false;
    emitMessage('encrypt', 'sender', 'written', record.direction, record.seq);
    publish();
    return true;
  }

  async function onRecord(token, frame) {
    if (!bound) return finishSession('BAD_ORDER', { notifyPeer: true, source: 'client' });
    if (frame.generation !== bound.generation) {
      pushEvent({ node: 'block', source: 'client', result: 'STALE' });
      notice('STALE');
      publish();
      return;
    }
    if (!worker) return finishSession('ENDED', { notifyPeer: false, source: 'client' });
    if (!(await refreshSnapshot(token))) {
      if (activeToken === token) finishSession('ENDED', { notifyPeer: true, source: 'client' });
      return;
    }
    const result = await callWorker('receive', frame);
    if (activeToken !== token) return;
    if (result?.code === 'STALE' || result?.code === 'DUPLICATE') {
      pushEvent({
        alias: aliasFor(frame.direction), node: 'block', source: 'receiver', result: result.code,
        direction: frame.direction, seq: frame.seq,
      });
      notice(result.code);
      publish();
      return;
    }
    if (result?.code === 'EXPIRED') {
      uiState = { ...uiState, nextIncoming: frame.seq + 1 };
      emitMessage('authenticate', 'receiver', 'passed', frame.direction, frame.seq);
      pushEvent({
        alias: aliasFor(frame.direction), node: 'block', source: 'receiver', result: 'EXPIRED',
        direction: frame.direction, seq: frame.seq,
      });
      notice('EXPIRED');
      publish();
      return;
    }
    if (result?.code) {
      emitMessage('authenticate', 'receiver', 'failed', frame.direction, frame.seq);
      let blockEvent = null;
      try {
        blockEvent = chatEvent({
          alias: aliasFor(frame.direction), node: 'block', source: 'receiver', result: result.code,
          direction: frame.direction, seq: frame.seq,
        });
      } catch { /* result code is from the fixed enum */ }
      finishSession(result.code, {
        notifyPeer: true, source: 'client', blockEvent, keepEvents: true,
      });
      return;
    }
    if (frame.seq === 1) {
      // The Worker authenticated and validated seq=1 confirm before returning.
      uiState = { ...uiState, peerConfirmed: true, nextIncoming: 2, error: null };
      publish();
      checkVerified();
      return;
    }
    if (!result?.entry || typeof result.entry !== 'object') {
      finishSession('BAD_FRAME', { notifyPeer: true, source: 'client' });
      return;
    }
    uiState = {
      ...uiState,
      nextIncoming: frame.seq + 1,
      history: [...uiState.history, result.entry].slice(-50),
      error: null,
    };
    emitMessage('authenticate', 'receiver', 'passed', frame.direction, frame.seq);
    emitMessage('deliver', 'receiver', 'delivered', frame.direction, frame.seq);
    notice('');
    publish();
  }

  async function onRelay(token, frame) {
    if (!bound || frame.generation !== bound.generation) return;
    if (worker) {
      const result = await callWorker('relay', frame);
      if (activeToken !== token) return;
      if (result?.code) {
        pushEvent({ node: 'block', source: 'server', result: result.code });
        notice(result.code);
        publish();
        return;
      }
    }
    if (frame.seq < 2) return; // confirm frames are not chat messages
    if (frame.direction !== bound.outgoingDirection) return;
    const key = `${frame.generation}:${frame.direction}:${frame.seq}:${frame.status}`;
    if (relaySeen.has(key)) return;
    relaySeen.add(key);
    emitMessage('relay', 'server', frame.status, frame.direction, frame.seq);
    publish();
  }

  async function open() {
    if (activeToken) return false;
    if (!canChat()) {
      throw new Error('当前是默认单流入口，不含战术通讯。请在「双人联机」中勾选「启用战术通讯（/game-chat）」后由双方重新连接。');
    }
    const token = ++tokenSeq;
    activeToken = token;
    clearTimeout(graceTimer);
    graceTimer = null;
    clearTimer();
    stream = null;
    streamPromise = null;
    bound = null;
    bindingKey = snapshotBinding(getSnapshot());
    fingerprintReady = false;
    verifiedEmitted = false;
    relaySeen = new Set();
    events = [];
    uiState = { ...createChatState(), available, pending: true };
    notice('');
    pushEvent({ node: 'select', source: 'client', result: 'tactics' });
    publish();
    startTimer(openTimeoutMs, () => {
      if (activeToken === token) finishSession('TIMEOUT', { notifyPeer: true, source: 'client' });
    });
    const callbacks = {
      onFrame(frame) { queueFrame(token, frame); },
      onClose(code) {
        if (activeToken !== token) return;
        finishSession(normalizeCode(code, 'ENDED'), { notifyPeer: false, source: 'client' });
      },
    };
    try {
      streamPromise = Promise.resolve(openChat(callbacks));
      const opened = await streamPromise;
      if (activeToken !== token) {
        try { opened.close(); } catch { /* closed */ }
        return false;
      }
      stream = opened;
      return true;
    } catch (error) {
      if (activeToken === token) {
        finishSession(normalizeCode(error?.message, 'UNSUPPORTED'), { notifyPeer: false, source: 'client' });
      }
      return false;
    }
  }

  async function cancel() {
    if (!activeToken) return false;
    finishSession('CANCELLED', { notifyPeer: true, source: 'client' });
    return true;
  }

  async function close() {
    if (!activeToken) return false;
    finishSession('ENDED', { notifyPeer: true, source: 'client' });
    return true;
  }

  async function sendText(text) {
    return sendMessage({ kind: 'text', text });
  }

  async function sendMarker(mark) {
    return sendMessage({ kind: 'marker', mark });
  }

  function syncSnapshot(snapshot) {
    if (!activeToken) return;
    if (!snapshot) {
      finishSession('ENDED', { notifyPeer: false, source: 'client' });
      return;
    }
    if (['Victory', 'Defeat', 'Aborted', 'Closed'].includes(snapshot.phase)) {
      finishSession('ENDED', { notifyPeer: true, source: 'client' });
      return;
    }
    if (bindingKey && snapshotBinding(snapshot) !== bindingKey) {
      finishSession('ENDED', { notifyPeer: true, source: 'client' });
    }
  }

  function lifecycleReset() {
    const token = activeToken;
    activeToken = 0;
    clearTimer();
    clearTimeout(graceTimer);
    graceTimer = null;
    terminateWorker();
    const s = stream;
    stream = null;
    streamPromise = null;
    if (token && s) {
      try { s.close(); } catch { /* closed */ }
    }
    bound = null;
    bindingKey = '';
    fingerprintReady = false;
    verifiedEmitted = false;
    relaySeen = new Set();
    events = [];
    uiState = { ...createChatState(), available };
    notice('');
    view.reset?.();
    view.setState?.({ ...uiState, available });
    view.setEvents?.([]);
  }

  return {
    open, cancel, close, verify, sendText, sendMarker,
    syncSnapshot, lifecycleReset,
    getState: () => ({ ...uiState }),
    getEvents: () => events,
  };
}