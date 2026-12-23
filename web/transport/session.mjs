import { matches } from '../../protocol/schema.mjs';
import { parseStrict } from '../../protocol/strict.mjs';

const MAX_REQUESTS = 64;
const replyTypes = new Map([
  ['Hello', 'HelloAck'], ['JoinRoom', 'JoinRoomResult'], ['LeaveRoom', 'LeaveRoomResult'],
  ['SetReady', 'CommandResult'], ['StartBattle', 'CommandResult'], ['PlayCard', 'CommandResult'],
  ['EndTurn', 'CommandResult'], ['RestartBattle', 'CommandResult'], ['SyncState', 'StateUpdate'],
]);

function matchesRequest(request, reply) {
  if (reply.type === 'ProtocolError') return true;
  if (request.protocol_version === 1) {
    return replyTypes.get(request.type) === reply.type
      && (reply.type !== 'StateUpdate' || reply.payload.reason === 'sync');
  }
  if (request.web_demo_version !== 1) return false;
  if (request.type === 'QuickStart') return reply.type === 'ControlResult';
  if (request.type === 'CertificateProbe') {
    return (reply.type === 'CertificateResult' && reply.payload.case === request.case)
      || (reply.type === 'ControlResult' && reply.payload.status === 'rejected');
  }
  return false;
}

async function loadSchema(name) {
  const response = await fetch('/protocol/' + name + '.schema.json', { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('无法加载接口合同');
  return response.json();
}

// This module owns the v1 session, including the pending requests for this connection only.
export function createSession(openTransport, { onMessage, onActivity, onClose, onError, onStatus }) {
  let channel = null, instance = null, sequence = 0, uncertain = null, schemas;
  const pending = new Map();
  // A timeout ends the promise, not the server operation. Retain only the
  // most recent request contexts, never their timers or promise callbacks.
  const timedOut = new Map();

  function notifyActivity() {
    onActivity(Boolean(uncertain) || [...pending.values()].some(p => p.track), uncertain);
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

  function request(message, track = true) {
    return new Promise((resolve, reject) => {
      if (!channel) throw new Error('连接未建立，请重新开始。');
      if (!instance && message.type !== 'Hello') throw new Error('服务端尚未确认连接。');
      if (pending.size >= MAX_REQUESTS) throw new Error('等待回执的请求过多。');
      const id = message.command_id;
      if (pending.has(id)) throw new Error('请求仍在等待回执。');
      channel.send(JSON.stringify(message));
      timedOut.delete(id);
      if (uncertain?.command_id === id) uncertain = null;
      const timer = setTimeout(() => {
        pending.delete(id);
        if (timedOut.size >= MAX_REQUESTS) timedOut.delete(timedOut.keys().next().value);
        timedOut.set(id, message);
        if (message.protocol_version === 1 && !['Hello', 'JoinRoom', 'SyncState', 'LeaveRoom'].includes(message.type)) {
          uncertain = message;
        }
        notifyActivity();
        reject(new Error(uncertain === message ? '结果未确认，请查询原请求。' : '请求确认超时。'));
      }, message.type === 'Hello' ? 5000 : 7000);
      pending.set(id, { message, resolve, reject, timer, track });
      notifyActivity();
    });
  }

  function receive(text) {
    const m = parseStrict(text);
    const entry = pending.get(m.command_id);
    if (m.protocol_version === 1) {
      if (!matches(schemas[0], m)) throw new Error('服务端消息未通过接口合同校验。');
      if (m.type === 'HelloAck' && (instance || entry?.message.type !== 'Hello')) throw new Error('握手回执不匹配。');
      if (!instance && !['HelloAck', 'ProtocolError'].includes(m.type)) throw new Error('服务端尚未确认连接。');
      if (instance && m.server_instance_id !== instance) throw new Error('服务端实例发生变化，请重新连接。');
      if (m.message_seq <= sequence) throw new Error('服务端消息序号异常。');
      sequence = m.message_seq;
      if (m.type === 'HelloAck') instance = m.server_instance_id;
    } else if (!instance || m.protocol_version !== 'web-demo/1' || !matches(schemas[1], m)) {
      throw new Error('未知服务端消息。');
    }
    if (m.command_id === null) {
      if (m.type !== 'ProtocolError' && m.type !== 'RoomClosed'
        && !(m.type === 'StateUpdate' && m.payload.reason !== 'sync')) {
        throw new Error('回执缺少请求编号。');
      }
      onMessage(m);
      return;
    }
    const original = entry?.message ?? timedOut.get(m.command_id)
      ?? (uncertain?.command_id === m.command_id ? uncertain : undefined);
    // A duplicate verdict or an evicted late response cannot update the game.
    if (!original) return;
    if (!matchesRequest(original, m)) throw new Error('回执类型与请求不匹配。');
    timedOut.delete(m.command_id);
    onMessage(m, original);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(m.command_id);
      entry.resolve(m);
    }
    if (uncertain?.command_id === m.command_id) uncertain = null;
    notifyActivity();
  }

  function disconnect() {
    const previous = channel;
    channel = null;
    previous?.close();
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('连接已结束。'));
    }
    pending.clear();
    timedOut.clear();
    instance = null;
    sequence = 0;
    uncertain = null;
    notifyActivity();
  }

  async function connect() {
    if (channel) disconnect();
    // Ignore callbacks from an old room after a scene change.
    const current = openTransport({
      onStatus(event) { if (current === channel) onStatus?.(event); },
      onText(text) {
        if (current !== channel) return;
        try { receive(text); }
        catch (error) {
          disconnect();
          onClose();
          onError(error.message);
        }
      },
      onClose() {
        if (current !== channel) return;
        disconnect();
        onClose();
      },
    });
    channel = current;
    try {
      const [, contract] = await Promise.all([current.ready, schemas ?? Promise.all([
        loadSchema('server-message'), loadSchema('web-control'),
      ])]);
      if (current !== channel) throw new Error('连接已结束。');
      schemas = contract;
      const reply = await request(command('Hello', null, { client_version: 'web-0.1.0' }));
      if (reply.type !== 'HelloAck') throw new Error('服务端未确认连接。');
    } catch (error) {
      if (current === channel) disconnect();
      throw error;
    }
  }

  return { connect, disconnect, request, command };
}
