import { matches, parseStrict } from '../../protocol/schema.mjs';
import { isReplyTo, quickStartReplies, validEvidence } from '../../protocol/replies.mjs';

const RECEIPT_TIMEOUT_MS = 7000;
const MAX_LATE_IDS = 32;

async function loadSchema(name) {
  const response = await fetch('/protocol/' + name + '.schema.json');
  if (!response.ok) throw new Error('无法加载接口合同');
  return response.json();
}

// This module owns the v1 session, including the pending requests for this connection only.
export function createSession(openTransport, { onMessage, onActivity, onClose, onError }) {
  let channel = null, instance = null, sequence = 0, uncertain = null, schema, web;
  let bootstrap = null, latestProbe = null;
  const pending = new Map();
  const late = new Map();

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

  function request(message, track = true, onSent) {
    return new Promise((resolve, reject) => {
      if (!channel) throw new Error('连接未建立，请重新开始。');
      const id = message.command_id;
      if (pending.has(id)) throw new Error('请求仍在等待回执。');
      const text = JSON.stringify(message);
      if (late.has(id) && JSON.stringify(late.get(id).message) !== text) throw new Error('查询原请求时不能变更内容。');
      channel.send(text);
      if (message.type === 'QuickStart') bootstrap = quickStartReplies(message.scenario);
      if (message.type === 'CertificateProbe') latestProbe = id;
      if (uncertain?.command_id === id) uncertain = null;
      const timer = setTimeout(() => {
        pending.delete(id);
        const count = (late.get(id)?.count ?? 0) + 1;
        late.set(id, { message, count, delivered: false });
        if (late.size > MAX_LATE_IDS) late.delete(late.keys().next().value);
        const mutation = ['SetReady', 'StartBattle', 'PlayCard', 'EndTurn', 'RestartBattle'].includes(message.type);
        if (mutation) uncertain = message;
        notifyActivity();
        reject(new Error(mutation ? '结果未确认，请查询原请求。' : '请求确认超时。'));
      }, RECEIPT_TIMEOUT_MS);
      pending.set(id, { message, resolve, reject, timer, track });
      notifyActivity();
      onSent?.();
    });
  }

  function receive(text) {
    const m = parseStrict(text);
    if (m.protocol_version === 1) {
      if (!matches(schema, m) || !validEvidence(m)) throw new Error('服务端消息未通过接口合同校验。');
      if (instance && m.server_instance_id !== instance) throw new Error('服务端实例发生变化，请重新连接。');
      if (m.message_seq <= sequence) throw new Error('服务端消息序号异常。');
      sequence = m.message_seq;
    } else if (!matches(web.$defs.response, m, web)) {
      throw new Error('未知服务端消息。');
    }
    if (!instance && !['HelloAck', 'ProtocolError'].includes(m.type)) throw new Error('尚未完成会话初始化。');
    // The v1 schema only permits null IDs on pushes and uncorrelated errors.
    const id = m.command_id;
    if (id === null) return onMessage(m);
    const entry = pending.get(id), expired = late.get(id);
    const original = entry?.message ?? expired?.message;
    if (!original && bootstrap?.(m)) return onMessage(m);
    if (!isReplyTo(original, m)) throw new Error('请求编号、类型或证书实验与回执不匹配。');
    if (original.type === 'QuickStart') bootstrap = null;
    if (m.type === 'HelloAck') instance = m.server_instance_id;
    if (expired && !entry) {
      if (--expired.count === 0) late.delete(id);
      // A retry may have resolved this command already. Never overwrite a newer probe.
      if (expired.delivered || (original.type === 'CertificateProbe' && latestProbe !== id)) return;
    }
    if (expired) expired.delivered = true;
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
    late.clear();
    bootstrap = null;
    latestProbe = null;
    instance = null;
    sequence = 0;
    uncertain = null;
    notifyActivity();
  }

  async function connect() {
    // Ignore callbacks from an old room after a scene change.
    const current = openTransport({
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
      const [, contract, controls] = await Promise.all([
        current.ready, schema ?? loadSchema('server-message'), web ?? loadSchema('web-demo'),
      ]);
      if (current !== channel) throw new Error('连接已结束。');
      schema = contract;
      web = controls;
      const reply = await request(command('Hello', null, { client_version: 'web-0.1.0' }));
      if (reply.type !== 'HelloAck') throw new Error('服务端未确认连接。');
    } catch (error) {
      if (current === channel) disconnect();
      throw error;
    }
  }

  return { connect, disconnect, request, command };
}
