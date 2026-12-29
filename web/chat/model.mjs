// 战术通讯 v1 的页面模型：只处理内容边界、身份解锁、序号、显示与脱敏事件，
// 不包含密码库、传输或明文回退。B/C 接入时由控制器调用这些纯函数。

export const CHAT_TEXT_MAX_BYTES = 512;
export const CHAT_HISTORY_LIMIT = 50;
export const CHAT_MARKS = Object.freeze({ focus: '集火', heal: '求治疗' });
export const CHAT_MARK_CODES = Object.freeze(Object.keys(CHAT_MARKS));
export const CHAT_NODE_IDS = Object.freeze(['select', 'handshake', 'derive', 'verify', 'encrypt', 'relay', 'authenticate', 'deliver', 'block']);
const BATTLE_ID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isBattleIdV4(value) {
  return typeof value === 'string' && BATTLE_ID_V4.test(value);
}
export const CHAT_NODES = Object.freeze([
  { id: 'select', title: '信道选择', source: '客户端', glyph: 'layers', description: '玩家选择出牌或打开聊天时，标明当前走游戏裁决还是战术通讯；只保留客户端记录。' },
  { id: 'handshake', title: '临时密钥协商', source: '客户端', glyph: 'shield', description: '双方同意后由客户端密码库开始握手；算法细节仅作教学示意，不展示密钥材料。' },
  { id: 'derive', title: '会话密钥派生', source: '客户端', glyph: 'pulse', description: '本地密码库完成握手后可收发加密记录；界面只显示收发方向与用途，不呈现密钥值。' },
  { id: 'verify', title: '队友身份核验', source: '客户端', glyph: 'users', description: '两端分别核对完整握手指纹，并收到对方加密确认；未完成前锁定发送。' },
  { id: 'encrypt', title: '消息加密', source: '发送方', glyph: 'code', description: '发送端密码库完成加密；区分已封装与已写出，失败不发包。' },
  { id: 'relay', title: '密文转发', source: '中继', glyph: 'send', description: '服务端核对成员关系并写出记录；只依据服务端事件标出排队或写出，不推断对端已读。' },
  { id: 'authenticate', title: '完整性验证', source: '接收方', glyph: 'check', description: '接收端取得认证解密结果；只报告验证结果，失败转到异常拦截。' },
  { id: 'deliver', title: '消息解密', source: '接收方', glyph: 'arrow', description: '认证解密成功且内容和时效检查通过后才交付聊天窗；与完整性验证共用一次库调用。' },
  { id: 'block', title: '异常拦截', source: '客户端 / 发送方 / 中继 / 接收方', glyph: 'cross', description: '任一端拒绝记录或协商失败时标明实际原因；没有依据时显示未判定，后续未执行节点留空。' },
]);

export const CHAT_ERROR_TEXT = Object.freeze({
  UNSUPPORTED: '当前入口不支持战术通讯。',
  NOT_ELIGIBLE: '当前对局不满足聊天条件（需要同一场正常战斗中的两名真人）。',
  ALREADY_OPEN: '已有聊天申请或会话，不能重复开启。',
  CANCELLED: '聊天申请已取消。',
  TIMEOUT: '核验或协商超时，本次聊天已结束。',
  ENDED: '本次聊天已结束。',
  BAD_FRAME: '聊天帧结构无效，本次聊天已停止。',
  BAD_ORDER: '消息顺序或阶段不符，本次聊天已停止。',
  HANDSHAKE_FAILED: '加密握手失败，本次聊天已停止。',
  UNVERIFIED: '身份核验未完成，发送已锁定。',
  STALE: '旧代记录已忽略。',
  DUPLICATE: '重复记录已忽略。',
  GAP: '消息序号缺失，本次聊天已停止。',
  AUTH_FAILED: '身份认证失败，本次聊天已停止。',
  INVALID_CONTENT: '内容不符合要求：需为 1–512 字节的非空白文本。',
  EXPIRED: '标记已过期：当前对局或回合已变化，未显示。',
  LIMIT: '未发送：超出频率或队列限制。',
});

export function chatErrorText(code) {
  return CHAT_ERROR_TEXT[code] ?? '操作未完成。';
}

export function utf8ByteLength(text) {
  return new TextEncoder().encode(String(text ?? '')).length;
}

function isWellFormed(text) {
  if (typeof text !== 'string') return false;
  if (typeof text.isWellFormed === 'function') return text.isWellFormed();
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

export function validateChatText(text) {
  if (!isWellFormed(text)) return { ok: false, code: 'INVALID_CONTENT' };
  if (!text.trim()) return { ok: false, code: 'INVALID_CONTENT' };
  const bytes = utf8ByteLength(text);
  if (bytes < 1 || bytes > CHAT_TEXT_MAX_BYTES) return { ok: false, code: 'INVALID_CONTENT', bytes };
  return { ok: true, bytes };
}

export function normalizeFingerprint(value) {
  if (typeof value !== 'string') return '';
  const compact = value.replace(/[\s:]/g, '');
  if (!compact) return '';
  return /^[0-9a-fA-F]+$/.test(compact) ? compact.toLowerCase() : compact;
}

export function fingerprintDisplay(value) {
  const normalized = normalizeFingerprint(value);
  if (!normalized) return '';
  return /^[0-9a-f]+$/.test(normalized) && normalized.length > 16
    ? normalized.replace(/(.{4})(?=.)/g, '$1 ')
    : normalized;
}

export function createChatState() {
  return {
    available: true,
    generation: 0,
    role: null,
    outgoingDirection: null,
    incomingDirection: null,
    fingerprint: null,
    localVerified: false,
    peerConfirmed: false,
    confirmSent: false,
    outgoingSeq: 0,
    nextIncoming: 1,
    history: [],
    error: null,
    ended: false,
  };
}

export function bindChat(previous, { generation, role }) {
  if (!Number.isInteger(generation) || generation < 1 || generation > 4294967295) throw new TypeError('聊天代次无效。');
  if (!['initiator', 'responder'].includes(role)) throw new TypeError('聊天角色无效。');
  return {
    ...createChatState(),
    available: previous?.available !== false,
    generation,
    role,
    outgoingDirection: role === 'initiator' ? 'i2r' : 'r2i',
    incomingDirection: role === 'initiator' ? 'r2i' : 'i2r',
  };
}

export function setFingerprint(state, fingerprint) {
  const normalized = normalizeFingerprint(fingerprint);
  if (!normalized) throw new TypeError('握手指纹不能为空。');
  return {
    ...state,
    fingerprint: normalized,
    localVerified: false,
    peerConfirmed: false,
    confirmSent: false,
    outgoingSeq: 0,
    nextIncoming: 1,
    history: [],
    error: null,
    ended: false,
  };
}

export function endChat(state, code = 'ENDED') {
  return { ...createChatState(), available: state?.available !== false, error: code, ended: true };
}

export function chatStatus(state) {
  if (!state || state.ended || state.error) return 'closed';
  if (!state.generation) return 'idle';
  if (!state.fingerprint) return 'bound';
  if (!state.localVerified) return 'verifying';
  if (!state.peerConfirmed) return 'awaiting_peer';
  if (!state.confirmSent) return 'awaiting_confirm_send';
  return 'unlocked';
}

export function canSendChat(state) {
  return Boolean(state && state.generation && state.fingerprint && state.localVerified && state.peerConfirmed && state.confirmSent && !state.ended && !state.error && state.outgoingSeq >= 1);
}

export function verifyLocalFingerprint(state, input) {
  if (!state?.generation || !state.fingerprint) return { ok: false, code: 'BAD_ORDER', state };
  const typed = normalizeFingerprint(input);
  if (!typed || typed !== state.fingerprint) {
    return { ok: false, code: 'AUTH_FAILED', state: endChat(state, 'AUTH_FAILED') };
  }
  const plaintext = {
    v: 1, generation: state.generation, direction: state.outgoingDirection, seq: 1, kind: 'confirm',
  };
  return {
    ok: true,
    confirm: plaintext,
    state: { ...state, localVerified: true, error: null },
  };
}

export function markConfirmSent(state) {
  if (!state?.localVerified || state.confirmSent) return state;
  return { ...state, confirmSent: true, outgoingSeq: Math.max(1, state.outgoingSeq) };
}

export function prepareUserMessage(state, input, snapshot) {
  if (!canSendChat(state)) return { ok: false, code: 'UNVERIFIED', state };
  const seq = state.outgoingSeq + 1;
  if (!Number.isInteger(seq) || seq < 2 || seq > 4294967295) return { ok: false, code: 'LIMIT', state };
  let plaintext;
  if (input?.kind === 'text') {
    const check = validateChatText(input.text);
    if (!check.ok) return { ok: false, code: check.code, state };
    plaintext = { v: 1, generation: state.generation, direction: state.outgoingDirection, seq, kind: 'text', text: input.text };
  } else if (input?.kind === 'marker') {
    if (!CHAT_MARK_CODES.includes(input.mark)) return { ok: false, code: 'INVALID_CONTENT', state };
    const battleId = snapshot?.battle_id;
    const round = snapshot?.round;
    if (!isBattleIdV4(battleId) || !Number.isInteger(round) || round < 1 || round > 1000000) {
      return { ok: false, code: 'INVALID_CONTENT', state };
    }
    plaintext = {
      v: 1, generation: state.generation, direction: state.outgoingDirection, seq, kind: 'marker',
      battle_id: battleId, round, mark: input.mark,
    };
  } else {
    return { ok: false, code: 'INVALID_CONTENT', state };
  }
  return { ok: true, plaintext, state: { ...state, outgoingSeq: seq } };
}

function allowedKeys(kind) {
  return {
    confirm: ['v', 'generation', 'direction', 'seq', 'kind'],
    text: ['v', 'generation', 'direction', 'seq', 'kind', 'text'],
    marker: ['v', 'generation', 'direction', 'seq', 'kind', 'battle_id', 'round', 'mark'],
  }[kind];
}

function hasExactKeys(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) return false;
  const own = Object.keys(object);
  return own.length === keys.length && keys.every(key => Object.hasOwn(object, key));
}

export function receiveChatContent(state, plaintext, snapshot) {
  if (!state?.generation) return { ok: false, code: 'BAD_ORDER', state };
  if (!plaintext || typeof plaintext !== 'object' || plaintext.v !== 1 || typeof plaintext.kind !== 'string') {
    return { ok: false, code: 'BAD_FRAME', state: endChat(state, 'BAD_FRAME') };
  }
  if (plaintext.generation !== state.generation) return { ok: false, code: 'STALE', state };
  const keys = allowedKeys(plaintext.kind);
  if (!keys || !hasExactKeys(plaintext, keys) || plaintext.direction !== state.incomingDirection) {
    return { ok: false, code: 'BAD_ORDER', state: endChat(state, 'BAD_ORDER') };
  }
  const seq = plaintext.seq;
  if (!Number.isInteger(seq) || seq < 1 || seq > 4294967295) {
    return { ok: false, code: 'BAD_ORDER', state: endChat(state, 'BAD_ORDER') };
  }
  if (seq === 1 && plaintext.kind !== 'confirm') return { ok: false, code: 'BAD_ORDER', state: endChat(state, 'BAD_ORDER') };
  if (seq < state.nextIncoming) return { ok: false, code: 'DUPLICATE', state };
  if (seq > state.nextIncoming) return { ok: false, code: 'GAP', state: endChat(state, 'GAP') };
  if (seq === 1) {
    return { ok: true, confirm: true, state: { ...state, nextIncoming: 2, peerConfirmed: true, error: null } };
  }
  if (plaintext.kind === 'confirm') return { ok: false, code: 'BAD_ORDER', state: endChat(state, 'BAD_ORDER') };
  if (!state.localVerified || !state.peerConfirmed || !state.confirmSent) {
    return { ok: false, code: 'UNVERIFIED', state: endChat(state, 'UNVERIFIED') };
  }
  if (plaintext.kind === 'text') {
    const check = validateChatText(plaintext.text);
    if (!check.ok) return { ok: false, code: check.code, state: endChat(state, check.code) };
    const entry = { kind: 'text', text: plaintext.text, generation: state.generation, direction: state.incomingDirection, seq };
    return {
      ok: true, shown: true, entry,
      state: { ...state, nextIncoming: seq + 1, history: [...state.history, entry].slice(-CHAT_HISTORY_LIMIT) },
    };
  }
  if (plaintext.kind === 'marker') {
    if (!CHAT_MARK_CODES.includes(plaintext.mark) || !isBattleIdV4(plaintext.battle_id) || !Number.isInteger(plaintext.round) || plaintext.round < 1 || plaintext.round > 1000000) {
      return { ok: false, code: 'INVALID_CONTENT', state: endChat(state, 'INVALID_CONTENT') };
    }
    const current = snapshot?.battle_id === plaintext.battle_id && snapshot?.round === plaintext.round;
    if (!current) {
      return { ok: true, shown: false, expired: true, code: 'EXPIRED', state: { ...state, nextIncoming: seq + 1 } };
    }
    const entry = { kind: 'marker', mark: plaintext.mark, label: CHAT_MARKS[plaintext.mark], generation: state.generation, direction: state.incomingDirection, seq };
    return {
      ok: true, shown: true, entry,
      state: { ...state, nextIncoming: seq + 1, history: [...state.history, entry].slice(-CHAT_HISTORY_LIMIT) },
    };
  }
  return { ok: false, code: 'BAD_FRAME', state: endChat(state, 'BAD_FRAME') };
}

const ALIAS = /^C[1-9][0-9]{0,5}$/;
const DIRECTIONS = new Set(['i2r', 'r2i']);
const REASONS = new Set(Object.keys(CHAT_ERROR_TEXT));
const EVENT_RESULTS = {
  select: { client: new Set(['game', 'tactics']) },
  handshake: { client: new Set(['started']) },
  derive: { client: new Set(['ready']) },
  verify: { client: new Set(['pending', 'verified']) },
  encrypt: { sender: new Set(['sealed', 'written']) },
  relay: { server: new Set(['queued', 'written']) },
  authenticate: { receiver: new Set(['passed', 'failed']) },
  deliver: { receiver: new Set(['delivered']) },
  block: {
    client: REASONS, sender: REASONS, server: REASONS, receiver: REASONS,
  },
};
const SEQ_NODES = new Set(['encrypt', 'relay', 'authenticate', 'deliver']);

// Validate and freeze one UI-safe event. Raw text, ciphertext, fingerprints and
// identifiers are never accepted because unknown fields are rejected.
export function chatEvent(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new TypeError('聊天事件无效。');
  const { alias, node, source, result, direction, seq } = fields;
  if (typeof alias !== 'string' || !ALIAS.test(alias)) throw new TypeError('聊天事件别名无效。');
  const allowed = EVENT_RESULTS[node]?.[source];
  if (!allowed || !allowed.has(result)) throw new TypeError('聊天事件节点或结果无效。');
  const base = { alias, node, source, result };
  if (node === 'block') {
    const keys = ['alias', 'node', 'source', 'result'];
    const conditional = ['direction', 'seq'];
    const own = Object.keys(fields);
    const hasAnySeq = conditional.some(k => Object.hasOwn(fields, k));
    if (hasAnySeq) {
      if (source === 'client' || own.length !== keys.length + 2 || !DIRECTIONS.has(direction) || !Number.isInteger(seq) || seq < 1 || seq > 4294967295) {
        throw new TypeError('聊天异常事件字段无效。');
      }
      return Object.freeze({ ...base, direction, seq });
    }
    if (own.length !== keys.length) throw new TypeError('聊天异常事件字段无效。');
    return Object.freeze(base);
  }
  if (SEQ_NODES.has(node)) {
    if (Object.keys(fields).length !== 6 || !DIRECTIONS.has(direction) || !Number.isInteger(seq) || seq < 1 || seq > 4294967295) {
      throw new TypeError('聊天消息事件字段无效。');
    }
    return Object.freeze({ ...base, direction, seq });
  }
  if (Object.keys(fields).length !== 4) throw new TypeError('聊天事件字段无效。');
  return Object.freeze(base);
}

export function isChatEvent(fields) {
  try { chatEvent(fields); return true; } catch { return false; }
}

export function sanitizeChatEvents(events) {
  if (!Array.isArray(events)) return [];
  return events.map(event => { try { return chatEvent(event); } catch { return null; } }).filter(Boolean);
}

export function renderChatStateLabel(state) {
  const status = chatStatus(state);
  return {
    idle: '尚未开启', bound: '已绑定，等待握手摘要', verifying: '待核对队友身份',
    awaiting_peer: '等待对方加密确认', awaiting_confirm_send: '准备发送加密确认', unlocked: '已核验，可发送',
    closed: state?.error ? '已停止' : '尚未开启',
  }[status] ?? '尚未开启';
}