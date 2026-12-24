// Reading topics only. The browser does not report handshake internals with a play.
export const topics = [
  ['TLS 1.3', '客户端检查证书信任链、服务器名称和握手签名，确认正在与谁通信。游戏服务端再根据连接识别出牌的玩家。'],
  ['X25519', '双方交换临时公钥，各自用本端的临时私钥和对方的公钥算出同一个共享秘密。私钥留在本端。'],
  ['HKDF', 'TLS 1.3 用 HKDF 结合共享秘密和握手记录，为不同阶段、不同方向派生密钥。发送出牌和接收回执各用一把密钥。'],
  ['AES-256-GCM', '发送方加密消息并生成认证标签。接收方核验标签以检查完整性，验证通过后再把明文交给游戏。'],
];

export function observation(event, trace) {
  if (event.node === 'certificate_verify') {
    if (event.outcome === 'info') return event.code === 'PROBE_TIMEOUT' ? '连接超时，请重试。' : '连接中断，请重试。';
    if (event.outcome === 'passed') return '证书信任链和服务器名称均通过验证。';
    return event.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
      ? '证书里的服务器名称与 localhost 不匹配，握手中止。'
      : '客户端不信任这张自签名证书，握手中止。';
  }
  if (event.node === 'dedup' && event.code === 'DUPLICATE_COMMAND') return '请求 ID 和内容与上次一致，服务端返回上次的裁决和当前快照。';
  if (event.node === 'decode' && event.code === 'UNKNOWN_FIELD') return '服务端在消息解析时拒绝了额外字段，牌局保持原状。';
  if (event.node === 'receipt') return trace.certificate ? '浏览器已收到证书验证报告。' : '浏览器已收到服务端回执。';
  return { passed: '已完成', rejected: '请求在此被拒绝', entered: '已进入此步骤', info: '已收到提示' }[event.outcome];
}
