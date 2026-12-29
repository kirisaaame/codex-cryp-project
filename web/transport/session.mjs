import { matches, parseStrict } from '../../protocol/schema.mjs';
import { REPLY_TYPE, isReplyTo, quickStartReplies, validEvidence } from '../../protocol/replies.mjs';
import { connectionTrace, connectionEvents, observe } from './trace.mjs';

const MAX_REQUESTS = 64;

function remember(map, id, value) {
  map.delete(id);
  map.set(id, value);
  if (map.size <= MAX_REQUESTS) return;
  const oldest = map.keys().next().value;
  map.delete(oldest);
  return oldest;
}

async function loadSchema(name) {
  const response = await fetch('/protocol/' + name + '.schema.json', { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('无法加载接口合同');
  return response.json();
}

// This module owns the v1 session, including the pending requests for this connection only.
export function createSession(openTransport, {
  chat = false,
  onMessage, onActivity, onClose, onError, onStatus, onTrace, onWaiting, onConnectionEvent,
}) {
  let channel = null, instance = null, sequence = 0, uncertain = null, schemas, trace;
  let chatEnabled = chat === true;
  let latestProbe = null, bootstrap = null, handshake = null;
  const pending = new Map();
  // Remember only IDs after delivery or eviction, never another payload.
  const retired = new Map();
  // A timeout ends the promise, not the server operation. Retain only the
  // most recent request contexts, never their timers or promise callbacks.
  const timedOut = new Map();

  function notifyActivity() {
    onActivity(Boolean(uncertain) || [...pending.values()].some(p => p.track), uncertain ? JSON.parse(uncertain.text) : null);
  }

  function command(type, snapshot, payload = {}) {
    const battle = ['PlayCard', 'EndTurn', 'RestartBattle'].includes(type);
    return {
      protocol_version: 1, command_id: crypto.randomUUID(), type, payload,
      server_instance_id: type === 'Hello' ? null : instance,
      room_id: ['Hello', 'JoinRoom'].includes(type) ? null : snapshot?.room_id ?? null,
      battle_id: battle ? snapshot?.battle_id ?? null : null,
      round: ['PlayCard', 'EndTurn'].includes(type) ? snapshot?.round ?? null : null,
    };
  }

  function request(message, track = true, onSent) {
    return new Promise((resolve, reject) => {
      if (!channel) throw new Error('连接未建立，请重新开始。');
      if (!instance && message.type !== 'Hello') throw new Error('服务端尚未确认连接。');
      if (pending.size >= MAX_REQUESTS) throw new Error('等待回执的请求过多。');
      const id = message.command_id;
      if (pending.has(id)) throw new Error('请求仍在等待回执。');
      const previous = timedOut.get(id) ?? (uncertain?.message.command_id === id ? uncertain : null);
      const attempt = trace?.attempt(message, Object.hasOwn(REPLY_TYPE, message.type) ? message.type : null);
      let text;
      try { text = JSON.stringify(message); }
      catch (error) { attempt?.sent('serialize'); throw error; }
      if (previous ? previous.text !== text : retired.get(id) === 'expired') {
        throw new Error('查询原请求时不能变更内容。');
      }
      // Never compare against a caller-owned object: targets can change in place.
      const context = { message: JSON.parse(text), text, attempt };
      const entry = { context, resolve, reject, track, sent: false };
      pending.set(id, entry);

      function timeout() {
        if (pending.get(id) !== entry) return;
        clearTimeout(entry.waitTimer);
        if (context.message.type === 'Hello') handshake?.failed('timeout');
        pending.delete(id);
        const evicted = remember(timedOut, id, context);
        if (evicted) remember(retired, evicted, 'expired');
        if (REPLY_TYPE[context.message.type] === 'CommandResult') uncertain = context;
        if (context.message.type !== 'CertificateProbe' || latestProbe === id) attempt?.state('timeout');
        notifyActivity();
        reject(new Error(uncertain === context ? '结果未确认，请查询原请求。' : '请求确认超时。'));
      }

      function failed(error) {
        if (pending.get(id) !== entry) return;
        pending.delete(id);
        attempt?.sent('send');
        reject(error);
        notifyActivity();
      }

      function sent() {
        if (pending.get(id) !== entry) return;
        entry.sent = true;
        timedOut.delete(id);
        retired.delete(id);
        if (uncertain === previous) uncertain = null;
        const { type, scenario } = context.message;
        if (type === 'CertificateProbe') latestProbe = id;
        if (type === 'QuickStart') bootstrap = { id, accept: quickStartReplies(scenario) };
        if (track && onWaiting && REPLY_TYPE[type] === 'CommandResult') {
          entry.waitTimer = setTimeout(() => {
            if (pending.get(id) === entry) observe(onWaiting, { type, command_id: id });
          }, 3000);
        }
        entry.timer = setTimeout(timeout, type === 'Hello' ? 5000 : 7000);
        attempt?.sent();
        if (onSent) {
          try { Promise.resolve(onSent()).catch(() => {}); } catch { /* observer only */ }
        }
        notifyActivity();
        if (entry.early && pending.get(id) === entry) deliver(entry.early, context, entry);
      }

      let write;
      try { write = channel.send(text); }
      catch (error) { failed(error); return; }
      // WebSocket returns synchronously. WebTransport resolves after writing this frame.
      if (typeof write?.then === 'function') {
        write.then(sent, failed);
        notifyActivity();
      } else sent();
    });
  }

  function deliver(m, context, entry) {
    const id = m.command_id;
    const { message: original, attempt } = context;
    if (bootstrap?.id === id) bootstrap = null;
    timedOut.delete(id);
    remember(retired, id, 'delivered');
    if (entry) {
      clearTimeout(entry.waitTimer);
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve(m);
    }
    if (uncertain === context) uncertain = null;
    // A superseded probe still settles its own promise, never the current display.
    if (original.type !== 'CertificateProbe' || latestProbe === id) {
      attempt?.received(m);
      onMessage(m, original);
    }
    notifyActivity();
  }

  function receive(text) {
    const m = parseStrict(text);
    const id = m.command_id;
    const entry = pending.get(id);
    if (m.protocol_version === 1) {
      if (!matches(schemas[0], m) || !validEvidence(m)) throw new Error('服务端消息与接口合同不匹配。');
      if (m.type === 'HelloAck' && (instance || entry?.context.message.type !== 'Hello')) throw new Error('握手回执不匹配。');
      if (!instance && !['HelloAck', 'ProtocolError'].includes(m.type)) throw new Error('服务端尚未确认连接。');
      if (instance && m.server_instance_id !== instance) throw new Error('服务端实例发生变化，请重新连接。');
      if (m.message_seq <= sequence) throw new Error('服务端消息序号异常。');
      sequence = m.message_seq;
      if (m.type === 'HelloAck') instance = m.server_instance_id;
    } else if (!instance || !matches(schemas[1].$defs.response, m, schemas[1])) {
      throw new Error('未知服务端消息。');
    }
    if (id === null) return onMessage(m);
    const context = entry?.context ?? timedOut.get(id)
      ?? (uncertain?.message.command_id === id ? uncertain : undefined);
    if (!context && retired.has(id)) return;
    if (!context && bootstrap?.accept(m)) return onMessage(m);
    if (!isReplyTo(context?.message, m)) throw new Error('回执类型与请求不匹配。');
    if (entry && !entry.sent) {
      entry.early ??= m;
      return;
    }
    deliver(m, context, entry);
  }

  function end(state, failure) {
    if (failure) handshake?.failed(failure);
    handshake = null;
    const previous = channel;
    channel = null;
    previous?.close();
    for (const p of pending.values()) {
      clearTimeout(p.waitTimer);
      clearTimeout(p.timer);
      if (!p.sent) p.context.attempt?.sent('send');
      p.context.attempt?.state(state);
      p.reject(new Error('连接已结束。'));
    }
    trace?.state(state);
    trace = null;
    pending.clear();
    timedOut.clear();
    retired.clear();
    latestProbe = null;
    bootstrap = null;
    instance = null;
    sequence = 0;
    uncertain = null;
    notifyActivity();
  }

  function disconnect() { end('closed'); }

  async function connect() {
    if (channel) disconnect();
    const traceId = crypto.randomUUID();
    handshake = onConnectionEvent ? connectionEvents(onConnectionEvent, traceId) : null;
    trace = onTrace ? connectionTrace(onTrace, traceId) : null;
    trace?.state('connecting');
    // Ignore callbacks from an old room after a scene change.
    let current = null, terminal = 'closed', failure = 'unknown';
    const callbacks = {
      chat: chatEnabled,
      onStatus(event) {
        if (current !== channel) return;
        if (event.state === 'failed') {
          terminal = 'failed';
          failure = event.code === 'timeout' ? 'timeout' : 'transport_error';
        }
        // end() records outstanding write failures before the terminal status.
        if (['connecting', 'ready'].includes(event.state)) trace?.state(event.state);
        onStatus?.(event);
      },
      onText(text) {
        if (current !== channel) return;
        try { receive(text); }
        catch (error) {
          end('failed', failure);
          onClose();
          onError(error.message);
        }
      },
      onClose() {
        if (current !== channel) return;
        end(terminal, failure);
        onClose();
      },
    };
    try {
      current = openTransport(callbacks);
      channel = current;
      const [, contract] = await Promise.all([current.ready, schemas ?? Promise.all([
        loadSchema('server-message'), loadSchema('web-demo'),
      ])]);
      if (current !== channel) throw new Error('连接已结束。');
      trace?.state('ready');
      schemas = contract;
      const reply = await request(command('Hello', null, { client_version: 'web-0.1.0' }));
      if (current !== channel) throw new Error('连接已结束。');
      if (reply.type !== 'HelloAck') throw new Error('服务端未确认连接。');
      handshake?.ready();
      return reply;
    } catch (error) {
      if (current === channel) end('failed', failure);
      throw error;
    }
  }

  function openChat(callbacks) {
    if (!instance || chatEnabled !== true || !channel?.openChat) throw new Error('UNSUPPORTED');
    return channel.openChat(callbacks);
  }
  function setChatEnabled(enabled) { chatEnabled = enabled === true; }
  function canChat() { return chatEnabled === true; }
  return { connect, disconnect, request, command, openChat, setChatEnabled, canChat };
}
