import { icon } from '/ui.mjs';
import { settings } from '/settings.mjs';
import { playbackState, subscribePlayback } from '../visualization/playback.mjs';
import {
  CHAT_MARKS, CHAT_MARK_CODES, CHAT_NODES, CHAT_NODE_IDS, CHAT_TEXT_MAX_BYTES,
  canSendChat, chatErrorText, chatStatus, createChatState, fingerprintDisplay, isBattleIdV4,
  sanitizeChatEvents, utf8ByteLength, validateChatText,
} from './model.mjs';

const BLOCK_LABEL = {
  UNSUPPORTED: '不支持', NOT_ELIGIBLE: '不符合条件', ALREADY_OPEN: '重复开流', CANCELLED: '已取消',
  TIMEOUT: '超时', ENDED: '已结束', BAD_FRAME: '帧无效', BAD_ORDER: '顺序错误', HANDSHAKE_FAILED: '握手失败',
  UNVERIFIED: '未核验', STALE: '旧代', DUPLICATE: '重复', GAP: '缺号', AUTH_FAILED: '认证失败',
  INVALID_CONTENT: '内容无效', EXPIRED: '过期', LIMIT: '超限',
};
const RESULT_LABEL = {
  select: { game: '游戏裁决', tactics: '战术通讯' },
  handshake: { started: '协商中' },
  derive: { ready: '已派生' },
  verify: { pending: '待确认', verified: '已确认' },
  encrypt: { sealed: '已加密', written: '已写出' },
  relay: { queued: '已排队', written: '已写出' },
  authenticate: { passed: '通过', failed: '失败' },
  deliver: { delivered: '已交付' },
};
const STATUS_LABEL = {
  idle: '尚未开启', bound: '已绑定', verifying: '待核对身份', awaiting_peer: '等待对方确认',
  awaiting_confirm_send: '等待发送确认', unlocked: '已核验，可发送', closed: '已停止',
};
const HINT_TEXT = {
  idle: '打开聊天后先核对完整握手指纹，双方确认前发送锁定；任何情况下都不会回退明文。',
  bound: '已分配聊天代次，等待本端密码库给出握手摘要。',
  verifying: '请通过当面扫码或可信渠道核对完整指纹；不输入匹配指纹不能解锁。',
  awaiting_peer: '本端已核对，等待对方通过加密会话发来确认。',
  awaiting_confirm_send: '本端已核对，需要先发送加密确认。',
  unlocked: '已核验可发送。Enter 发送，Shift+Enter 换行；输入法组合期间不会发送。',
};

// Page-level teaching panels only receive a whitelist summary. Never dispatch
// the raw chat state, history, fingerprint, or draft through DOM events.
function presentationSummary(state) {
  return {
    available: state?.available !== false,
    pending: Boolean(state?.pending),
    started: Boolean(state?.generation),
    ended: Boolean(state?.ended),
    error: typeof state?.error === 'string' && Object.hasOwn(BLOCK_LABEL, state.error) ? state.error : null,
    hasFingerprint: Boolean(state?.fingerprint),
    localVerified: Boolean(state?.localVerified),
    peerConfirmed: Boolean(state?.peerConfirmed),
    confirmSent: Boolean(state?.confirmSent),
  };
}

function traceNode(event) {
  return {
    node: event.node,
    source: event.source,
    result: event.result,
    ...(event.direction ? { direction: event.direction } : {}),
    ...(Number.isInteger(event.seq) ? { seq: event.seq } : {}),
  };
}

function eventKey(event) {
  return [event.node, event.source, event.result, event.direction ?? '', event.seq ?? ''].join('|');
}

function eventSignature(list) {
  return list.map(eventKey).join(';');
}

function hasNewOutgoingWrite(previousEvents, nextEvents, state) {
  if (!state?.outgoingDirection) return false;
  const previous = new Set(previousEvents.map(eventKey));
  return nextEvents.some(event => event.node === 'encrypt' && event.source === 'sender' && event.result === 'written'
    && event.direction === state.outgoingDirection && !previous.has(eventKey(event)));
}

function validSnapshot(snapshot) {
  return Boolean(snapshot && isBattleIdV4(snapshot.battle_id) && Number.isInteger(snapshot.round) && snapshot.round >= 1 && snapshot.round <= 1000000);
}

export function createTacticsChat({ mount, traceMount = null, available = false, getSnapshot = () => null, onIntent = () => {} } = {}) {
  if (!mount) throw new Error('缺少战术通讯挂载点。');
  mount.classList.add('tactics-chat');
  mount.innerHTML = `
    <header class="chat-head">
      <div><span class="eyebrow">TACTICAL CHANNEL</span><h3>战术通讯</h3></div>
      <div class="chat-head-actions">
        <span class="status-pill" id="chat-status" data-tone="idle">尚未开启</span>
        <button type="button" class="icon-button" id="chat-collapse" aria-label="收起聊天" aria-expanded="true">${icon('arrow')}</button>
      </div>
    </header>
    <div class="chat-body" id="chat-body">
      <p class="chat-hint" id="chat-hint"></p>
      <div class="chat-actions">
        <button type="button" class="button quiet small" id="chat-open">申请开启</button>
        <button type="button" class="button quiet small" id="chat-cancel" hidden>取消申请</button>
        <button type="button" class="button quiet small" id="chat-close" hidden>关闭聊天</button>
      </div>
      <section class="chat-identity" id="chat-identity" aria-label="队友身份核验" hidden>
        <div class="chat-identity-row"><span>握手摘要完整指纹</span><code id="chat-fingerprint">—</code></div>
        <div class="chat-identity-row"><span>本端核对</span><b id="chat-local-state">待核对</b></div>
        <div class="chat-identity-row"><span>对方加密确认</span><b id="chat-peer-state">待确认</b></div>
        <label class="chat-fp-label" for="chat-fingerprint-input">输入对方可信渠道给出的完整指纹</label>
        <div class="chat-fp-row">
          <input id="chat-fingerprint-input" type="text" autocomplete="off" spellcheck="false">
          <button type="button" class="button quiet small" id="chat-verify">核对指纹</button>
        </div>
      </section>
      <div class="chat-messages" id="chat-messages" role="log" aria-live="polite" aria-label="最近聊天消息"></div>
      <div class="chat-composer">
        <label class="chat-input-label" for="chat-text">战术短文本</label>
        <textarea id="chat-text" rows="2" autocomplete="off" spellcheck="false"></textarea>
        <div class="chat-counter-row"><span id="chat-counter">0 / ${CHAT_TEXT_MAX_BYTES} 字节</span><span id="chat-error" role="alert"></span></div>
        <div class="chat-composer-actions">
          <button type="button" class="button quiet small" id="chat-mark-focus" data-mark="focus" aria-label="发送标记 集火">集火</button>
          <button type="button" class="button quiet small" id="chat-mark-heal" data-mark="heal" aria-label="发送标记 求治疗">求治疗</button>
          <button type="button" class="button primary small" id="chat-send">发送${icon('send')}</button>
        </div>
      </div>
    </div>`;

  const refs = {
    collapse: mount.querySelector('#chat-collapse'), body: mount.querySelector('#chat-body'),
    status: mount.querySelector('#chat-status'), hint: mount.querySelector('#chat-hint'),
    open: mount.querySelector('#chat-open'), cancel: mount.querySelector('#chat-cancel'), close: mount.querySelector('#chat-close'),
    identity: mount.querySelector('#chat-identity'), fingerprint: mount.querySelector('#chat-fingerprint'),
    localState: mount.querySelector('#chat-local-state'), peerState: mount.querySelector('#chat-peer-state'),
    fpInput: mount.querySelector('#chat-fingerprint-input'), verify: mount.querySelector('#chat-verify'),
    messages: mount.querySelector('#chat-messages'), text: mount.querySelector('#chat-text'),
    counter: mount.querySelector('#chat-counter'), error: mount.querySelector('#chat-error'),
    send: mount.querySelector('#chat-send'),
    marks: Object.fromEntries(CHAT_MARK_CODES.map(code => [code, mount.querySelector(`[data-mark="${code}"]`)])),
  };

  let state = { ...createChatState(), available: Boolean(available) };
  let events = [];
  let visibleEvents = 0;
  let replaying = false;
  let replayAccumulator = 0;
  let selectedNode = null;
  let composing = false;
  let collapsed = false;
  let actionError = '';
  let actionCode = '';
  let validationError = '';
  let draftBlocked = false;
  let sessionEpoch = 0;
  let draftRevision = 0;
  let traceRefs = null;
  let clearedSession = false;
  let liveActivity = false;

  if (traceMount) {
    traceMount.classList.add('chat-trace');
    traceMount.innerHTML = `
      <div class="chat-trace-head">
        <div class="chat-trace-title"><span class="eyebrow">TACTICS CHANNEL</span><h3>消息经过哪些节点？</h3></div>
        <div class="chat-legend" aria-label="节点状态图例"><span><i class="legend-dot done"></i>完成</span><span><i class="legend-dot now"></i>当前讲解</span><span><i class="legend-dot idle"></i>未观测</span></div>
      </div>
      <div class="chat-trace-nodes" id="chat-trace-nodes"></div>
      <article class="focal-card" id="chat-focal-card" aria-live="polite">
        <header class="focal-head">
          <span class="focal-num" id="chat-focal-step">05</span>
          <div class="focal-title"><h3 id="chat-focal-title">混合加密原理</h3><span>节点简读</span></div>
          <span class="teaching-badge">教学示意</span>
          <button type="button" class="guide-open-btn" id="open-aes-guide">${icon('layers')}展开 AES-GCM 四步图解</button>
        </header>
        <div class="focal-flow" id="chat-focal-flow"></div>
        <div class="focal-principles" id="chat-focal-principles"></div>
        <div class="focal-evidence">
          <section class="chat-trace-explanation" aria-label="战术通讯节点说明">
            <div class="eyebrow" id="chat-trace-label">战术通讯</div>
            <p id="chat-trace-text"></p>
          </section>
        </div>
      </article>
      <section class="server-view" aria-label="服务器能看到什么">
        <header class="server-view-head"><div><span class="eyebrow">VISIBLE TO RELAY</span><h3>服务器能看到什么？</h3></div><span>聊天帧结构示意 · 不按实际长度绘制</span></header>
        <div class="server-visible-row"><span>长度头</span><span>版本、类型、会话代次、方向、序号</span><strong>${icon('lock')}加密记录（密文与认证标签）</strong></div>
        <p>服务器能解开 QUIC 外层，按房间成员关系转发。<b>聊天密钥只在两端</b>，服务器看不到内容。</p>
        <div class="server-note">${icon('info')}<span><b>本机已写出</b> 只能确认发送端的操作。服务器是否转发、队友是否收到，仍需各自的记录。</span></div>
      </section>`;
    const nodes = traceMount.querySelector('#chat-trace-nodes');
    nodes.innerHTML = CHAT_NODES.map(node => `
      <button type="button" class="flow-node chat-flow-node" data-chat-node="${node.id}" data-state="idle" aria-pressed="false">
        <span class="node-icon">${icon(node.glyph)}</span>
        <span><span class="node-title">${node.title}</span><span class="node-source">${node.source}</span></span>
        <span class="node-state">—</span>
      </button>`).join('');
    traceRefs = {
      nodes, label: traceMount.querySelector('#chat-trace-label'), text: traceMount.querySelector('#chat-trace-text'),
      buttons: new Map(CHAT_NODE_IDS.map(id => [id, nodes.querySelector(`[data-chat-node="${id}"]`)])),
    };
    nodes.addEventListener('click', event => {
      const button = event.target.closest('[data-chat-node]');
      if (!button) return;
      selectedNode = button.dataset.chatNode;
      renderTrace();
    });
  }

  function toast(text) {
    actionError = text;
    actionCode = '';
    draftBlocked = false;
    renderError();
  }

  async function dispatch(intent, draftAt = null) {
    const atEpoch = sessionEpoch;
    try {
      const result = await onIntent(intent);
      if (atEpoch !== sessionEpoch) return false;
      if (result === false) return false;
      if (draftAt !== null && draftAt !== draftRevision) return true;
      if (!draftBlocked) {
        actionError = '';
        actionCode = '';
      }
      renderError();
      return true;
    } catch (error) {
      if (atEpoch !== sessionEpoch) return false;
      if (draftAt !== null && draftAt !== draftRevision) return false;
      toast(error?.message || '操作未完成。');
      return false;
    }
  }

  function currentErrorText() {
    if (actionError) return actionError;
    if (validationError) return validationError;
    if (state.error) return chatErrorText(state.error);
    if (state.ended) return '本次聊天已结束，重新开启必须重新核验。';
    if (!available || state.available === false) return '当前入口不支持战术通讯或尚未接入加密库，发送保持锁定，不会回退明文。';
    return '';
  }

  function renderError() {
    refs.error.textContent = currentErrorText();
    refs.error.dataset.code = actionCode || state.error || '';
  }

  function updateCounter() {
    const value = refs.text.value;
    const bytes = utf8ByteLength(value);
    refs.counter.textContent = `${bytes} / ${CHAT_TEXT_MAX_BYTES} 字节`;
    refs.counter.classList.toggle('over', bytes > CHAT_TEXT_MAX_BYTES);
    validationError = '';
    if (value) {
      const check = validateChatText(value);
      if (!check.ok) validationError = bytes > CHAT_TEXT_MAX_BYTES ? '内容超过 512 字节。' : '内容不能为空白或包含无效字符。';
    }
    renderError();
    refs.send.disabled = !isUnlocked() || !validateChatText(value).ok;
  }

  function isUnlocked() {
    return Boolean(available && state.available !== false && canSendChat(state));
  }

  function renderMessages() {
    refs.messages.replaceChildren();
    const history = Array.isArray(state.history) ? state.history.slice(-50) : [];
    if (!history.length) {
      const empty = document.createElement('p');
      empty.className = 'log-placeholder';
      empty.textContent = state.generation ? '还没有战术消息。' : '还没有战术消息；开启并完成身份核验后才能收发。';
      refs.messages.append(empty);
      return;
    }
    for (const entry of history) {
      const row = document.createElement('article');
      row.className = `chat-message ${entry.kind}`;
      row.dataset.kind = entry.kind;
      const meta = document.createElement('span');
      meta.className = 'chat-message-meta';
      const who = entry.direction === state.outgoingDirection ? '我' : '队友';
      meta.textContent = entry.kind === 'marker' ? `${who} · 标记` : `${who} · 文本`;
      const body = document.createElement('p');
      body.textContent = entry.kind === 'marker' ? (CHAT_MARKS[entry.mark] ?? entry.label ?? '') : String(entry.text ?? '');
      row.append(meta, body);
      refs.messages.append(row);
    }
  }

  function renderState() {
    const status = chatStatus(state);
    const usable = Boolean(available && state.available !== false);
    const waitingPeer = Boolean(usable && state.pending && !state.generation && !state.ended && !state.error);
    refs.status.textContent = waitingPeer ? '等待队友同意' : STATUS_LABEL[status] ?? '尚未开启';
    refs.status.dataset.tone = waitingPeer ? 'pending'
      : status === 'unlocked' ? 'ready' : status === 'closed' && state.error ? 'error' : status;
    const hint = !usable
      ? '当前入口不支持战术通讯或尚未接入加密库：发送保持锁定，不会回退明文。'
      : waitingPeer ? '已提交申请，等待队友也打开聊天；可取消申请，不会回退明文。'
        : state.ended && !state.error ? '本次聊天已结束，重新开启需要再次核验。' : HINT_TEXT[status] ?? HINT_TEXT.idle;
    refs.hint.textContent = hint;

    const idle = !waitingPeer && (status === 'idle' || (status === 'closed' && !state.generation));
    refs.open.hidden = !idle;
    refs.open.disabled = !usable;
    refs.open.textContent = state.ended ? '重新申请开启' : '申请开启';
    refs.cancel.hidden = !(usable && (state.pending || (state.generation && !isUnlocked() && !state.ended && !state.error)));
    refs.close.hidden = !(usable && (state.generation || state.pending));

    const showIdentity = Boolean(state.generation && !state.ended);
    refs.identity.hidden = !showIdentity;
    refs.fingerprint.textContent = state.fingerprint ? fingerprintDisplay(state.fingerprint) : '等待本端密码库给出完整指纹';
    refs.localState.textContent = state.localVerified ? '已核对' : '待核对';
    refs.localState.dataset.ok = String(Boolean(state.localVerified));
    refs.peerState.textContent = state.peerConfirmed ? '已收到加密确认' : '待确认';
    refs.peerState.dataset.ok = String(Boolean(state.peerConfirmed));
    refs.fpInput.disabled = !usable || !state.fingerprint || Boolean(state.localVerified);
    refs.verify.disabled = !usable || !state.fingerprint || Boolean(state.localVerified);
    if (state.localVerified || !showIdentity) refs.fpInput.value = '';

    const unlocked = isUnlocked();
    refs.text.disabled = !unlocked;
    refs.text.placeholder = unlocked ? '输入战术短文本（1–512 字节）…' : '身份核验完成前发送已锁定';
    for (const code of CHAT_MARK_CODES) {
      refs.marks[code].disabled = !unlocked || !validSnapshot(getSnapshot());
    }
    renderMessages();
    updateCounter();
    renderError();
    mount.dispatchEvent(new CustomEvent('sgl-chat-state', { bubbles: true, detail: { summary: presentationSummary(state) } }));
  }

  function renderTrace() {
    if (!traceRefs) return;
    const shown = events.slice(0, Math.max(0, Math.min(visibleEvents, events.length)));
    const handshakeReady = shown.some(event => event.node === 'derive' && event.result === 'ready');
    const showClearedPath = clearedSession && !shown.some(event => ['select', 'handshake', 'derive', 'verify'].includes(event.node));
    for (const node of CHAT_NODES) {
      const button = traceRefs.buttons.get(node.id);
      const nodeEvents = shown.filter(event => event.node === node.id);
      const last = nodeEvents.at(-1);
      let tone = 'idle';
      let label = node.id === 'relay' ? '未观测' : '未发生';
      if (showClearedPath) {
        if (['select', 'handshake', 'derive', 'verify'].includes(node.id)) label = '记录已清除';
        else if (node.id === 'relay') label = '未观测';
      }
      if (last) {
        let result = last.result;
        // A handshake event is historical. Once key derivation is ready, the
        // negotiation has completed; keep showing it as "协商中" only before then.
        if (node.id === 'handshake' && result === 'started' && handshakeReady) result = 'negotiated';
        const failed = result === 'failed' || node.id === 'block';
        tone = failed ? 'rejected' : result === 'pending' || (node.id === 'handshake' && result === 'started' && !handshakeReady) ? 'waiting' : 'passed';
        label = node.id === 'block' ? (BLOCK_LABEL[result] ?? '异常')
          : result === 'negotiated' ? '已协商'
            : (RESULT_LABEL[node.id]?.[result] ?? result);
      }
      button.dataset.state = tone;
      button.classList.toggle('passed', tone === 'passed');
      button.classList.toggle('rejected', tone === 'rejected');
      button.classList.toggle('teaching', tone === 'waiting');
      const stateLabel = button.querySelector('.node-state');
      stateLabel.textContent = label;
      button.setAttribute('aria-pressed', String(node.id === selectedNode));
    }
    const selected = CHAT_NODES.find(node => node.id === selectedNode);
    if (!selected) {
      traceRefs.label.textContent = '战术通讯';
      traceRefs.text.textContent = '只显示客户端、中继与接收方实际上报的事件；没有证据的节点保持未观测或未发生，不推断已读。';
    } else {
      traceRefs.label.textContent = `${selected.title} · ${selected.source}`;
      const nodeEvents = shown.filter(event => event.node === selected.id);
      const last = nodeEvents.at(-1);
      const detail = last
        ? `最近事件：${last.source} · ${last.node === 'block' ? (BLOCK_LABEL[last.result] ?? '异常') : (last.node === 'handshake' && last.result === 'started' && handshakeReady ? '已协商' : (RESULT_LABEL[selected.id]?.[last.result] ?? last.result))}${last.direction ? ` · ${last.direction === 'i2r' ? '发起方→应答方' : '应答方→发起方'} · #${last.seq}` : ''}。`
        : selected.id === 'relay' ? '尚无服务端转发证据，界面保持未观测，不推断对端已读。' : '尚无运行时事件；界面不推断未执行节点。';
      traceRefs.text.textContent = `${selected.description} ${detail}`;
    }
    const activity = liveActivity;
    liveActivity = false;
    traceMount.dispatchEvent(new CustomEvent('sgl-chat-trace', {
      bubbles: true,
      detail: { selected: selectedNode, events: shown.map(traceNode), summary: presentationSummary(state), activity },
    }));
  }

  // The play trace and the chat trace share one pause/replay control. Incoming
  // events keep updating the controller and message panel while paused; only
  // the visible cursor through sanitized events is frozen.
  subscribePlayback(type => {
    if (type === 'pause') {
      if (!playbackState().paused && !replaying) visibleEvents = events.length;
      renderTrace();
    } else if (type === 'reset') {
      if (!replaying) visibleEvents = events.length;
      renderTrace();
    } else if (type === 'replay') {
      replaying = true;
      replayAccumulator = 0;
      visibleEvents = 0;
      renderTrace();
    }
  });

  setInterval(() => {
    if (!replaying || playbackState().paused) return;
    if (visibleEvents >= events.length) { replaying = false; return; }
    replayAccumulator += 100 * settings.speed;
    if (replayAccumulator < 420) return;
    replayAccumulator = 0;
    visibleEvents = Math.min(events.length, visibleEvents + 1);
    if (visibleEvents >= events.length) replaying = false;
    renderTrace();
  }, 100);

  function sendText() {
    if (!isUnlocked() || composing) return;
    const text = refs.text.value;
    const check = validateChatText(text);
    if (!check.ok) {
      actionError = utf8ByteLength(text) > CHAT_TEXT_MAX_BYTES ? '内容超过 512 字节。' : '内容不能为空白或包含无效字符。';
      actionCode = check.code ?? '';
      draftBlocked = false;
      renderError();
      return;
    }
    // A resend clears the previous "not sent" notice, then the controller may
    // set it again if this attempt is still over the limit.
    actionError = '';
    actionCode = '';
    draftBlocked = false;
    renderError();
    const atEpoch = sessionEpoch;
    const atDraftRevision = draftRevision;
    void dispatch({ type: 'send-text', text }, atDraftRevision).then(ok => {
      if (atEpoch !== sessionEpoch) return;
      if (ok && isUnlocked() && atDraftRevision === draftRevision) {
        refs.text.value = '';
        draftRevision += 1;
        actionError = '';
        actionCode = '';
        draftBlocked = false;
        updateCounter();
      }
      refs.text.focus();
    });
  }

  refs.open.addEventListener('click', () => { if (available) void dispatch({ type: 'open' }); });
  refs.cancel.addEventListener('click', () => { void dispatch({ type: 'cancel' }); });
  refs.close.addEventListener('click', () => { void dispatch({ type: 'close' }); });
  refs.verify.addEventListener('click', () => {
    const input = refs.fpInput.value.trim();
    if (!input) { toast('请输入完整握手指纹。'); return; }
    void dispatch({ type: 'verify', fingerprint: input });
  });
  refs.send.addEventListener('click', sendText);
  for (const code of CHAT_MARK_CODES) {
    refs.marks[code].addEventListener('click', () => {
      if (!isUnlocked()) return;
      void dispatch({ type: 'send-marker', mark: code });
    });
  }
  refs.text.addEventListener('input', () => {
    draftRevision += 1;
    actionError = '';
    actionCode = '';
    draftBlocked = false;
    updateCounter();
  });
  refs.text.addEventListener('compositionstart', () => { composing = true; });
  refs.text.addEventListener('compositionend', () => { composing = false; });
  refs.text.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.isComposing || composing || event.keyCode === 229) return;
    event.preventDefault();
    sendText();
  });
  refs.collapse.addEventListener('click', () => {
    collapsed = !collapsed;
    refs.body.hidden = collapsed;
    refs.collapse.setAttribute('aria-expanded', String(!collapsed));
    refs.collapse.setAttribute('aria-label', collapsed ? '展开聊天' : '收起聊天');
    mount.classList.toggle('collapsed', collapsed);
  });

  renderState();
  renderTrace();

  function clearSessionUi() {
    sessionEpoch += 1;
    draftRevision += 1;
    actionError = '';
    actionCode = '';
    validationError = '';
    draftBlocked = false;
    composing = false;
    refs.text.value = '';
    refs.fpInput.value = '';
    events = [];
    visibleEvents = 0;
    replaying = false;
    replayAccumulator = 0;
    selectedNode = null;
    liveActivity = false;
  }

  return {
    setState(next) {
      const normalized = { ...createChatState(), ...next, available: next?.available ?? available };
      const generationChanged = (normalized.generation ?? 0) !== (state.generation ?? 0);
      const endedNow = Boolean(normalized.ended) && !state.ended;
      if (generationChanged || endedNow) {
        if (endedNow) clearedSession = Boolean(normalized.error && (state.generation || state.fingerprint || events.length));
        else if (normalized.generation) clearedSession = false;
        clearSessionUi();
      }
      state = normalized;
      renderState();
      if (generationChanged || endedNow) renderTrace();
    },
    setEvents(next) {
      const previousEvents = events;
      const nextEvents = sanitizeChatEvents(next);
      liveActivity = nextEvents.length > 0 && eventSignature(nextEvents) !== eventSignature(previousEvents);
      const focusOwnWrite = !replaying && !playbackState().paused
        && !document.body.classList.contains('guide-open')
        && hasNewOutgoingWrite(previousEvents, nextEvents, state);
      events = nextEvents;
      if (replaying || playbackState().paused) visibleEvents = Math.min(visibleEvents, events.length);
      else visibleEvents = events.length;
      if (focusOwnWrite) selectedNode = 'encrypt';
      renderTrace();
    },
    getEvents() { return events; },
    getState() { return state; },
    clearDraft() {
      refs.text.value = '';
      draftRevision += 1;
      actionError = '';
      actionCode = '';
      validationError = '';
      draftBlocked = false;
      updateCounter();
      renderError();
    },
    notice(code) {
      if (code) {
        actionError = chatErrorText(code);
        actionCode = code;
        draftBlocked = code === 'LIMIT';
      } else if (!draftBlocked) {
        actionError = '';
        actionCode = '';
      }
      renderError();
    },
    focusComposer() { if (isUnlocked()) refs.text.focus(); },
    reset() {
      clearSessionUi();
      clearedSession = false;
      state = { ...createChatState(), available: Boolean(available) };
      renderState();
      renderTrace();
    },
  };
}