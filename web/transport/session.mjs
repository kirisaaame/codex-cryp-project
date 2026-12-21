import { matches } from '/protocol/schema.mjs';

async function loadSchema() {
  const response = await fetch('/protocol/server-message.schema.json');
  if (!response.ok) throw new Error('无法加载接口合同');
  return response.json();
}

// This module owns the v1 session, including the pending requests for this connection only.
export function createSession(openTransport, { onMessage, onActivity, onClose, onError }) {
  let channel = null, instance = null, sequence = 0, uncertain = null, schema;
  const pending = new Map();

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
      const id = message.command_id;
      if (pending.has(id)) throw new Error('请求仍在等待回执。');
      channel.send(JSON.stringify(message));
      if (uncertain?.command_id === id) uncertain = null;
      const timer = setTimeout(() => {
        pending.delete(id);
        if (message.protocol_version === 1 && !['Hello', 'JoinRoom', 'SyncState', 'LeaveRoom'].includes(message.type)) {
          uncertain = message;
        }
        notifyActivity();
        reject(new Error(uncertain ? '结果未确认，请查询原请求。' : '请求确认超时。'));
      }, 7000);
      pending.set(id, { message, resolve, reject, timer, track });
      notifyActivity();
    });
  }

  function receive(text) {
    const m = JSON.parse(text);
    if (m.protocol_version === 1) {
      if (!matches(schema, m)) throw new Error('服务端消息未通过接口合同校验。');
      if (instance && m.server_instance_id !== instance) throw new Error('服务端实例发生变化，请重新连接。');
      if (m.message_seq <= sequence) throw new Error('服务端消息序号异常。');
      sequence = m.message_seq;
      if (m.type === 'HelloAck') instance = m.server_instance_id;
    } else if (m.protocol_version !== 'web-demo/1' || !['ControlResult', 'CertificateResult'].includes(m.type)
      || !m.payload || typeof m.command_id !== 'string') {
      throw new Error('未知服务端消息。');
    }
    const entry = pending.get(m.command_id);
    onMessage(m, entry?.message);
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
      const [, contract] = await Promise.all([current.ready, schema ?? loadSchema()]);
      if (current !== channel) throw new Error('连接已结束。');
      schema = contract;
      const reply = await request(command('Hello', null, { client_version: 'web-0.1.0' }));
      if (reply.type !== 'HelloAck') throw new Error('服务端未确认连接。');
    } catch (error) {
      if (current === channel) disconnect();
      throw error;
    }
  }

  return { connect, disconnect, request, command };
}
