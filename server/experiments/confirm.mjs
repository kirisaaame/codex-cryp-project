const impacts = new Map([
  ['normal', '普通对照，使用独立测试证书创建双人房间。'],
  ['cert_untrusted', '证书不受信任，预期连接失败，不会入房。'],
  ['cert_hostname', '证书主机名不符，预期连接失败，不会入房。'],
  ['duplicate_request', '重复请求，两个窗口加入同一固定开局，重发已处理的出牌。'],
  ['forged_value', '数值伪造，两个窗口加入同一固定开局，发送含额外字段的演示请求。'],
]);

// Local console only. Ask BEFORE calling start: launcherQueue.start immediately
// stops the active process, even if the new service later fails to bind.
export async function confirmStart(owner, scenario, current, ask, signal) {
  if (!impacts.has(scenario)) throw new Error('未知实验场景');
  const warning = current ? '切换将中止并清理当前实验，关闭旧页面，无法恢复旧对局。' : '';
  const answer = await ask(warning + '即将启动本机隔离实验。' + impacts.get(scenario) +
    '不影响默认普通房。输入 yes 确认，其他输入取消。');
  if (answer !== 'yes' || signal?.aborted) return null;
  return owner.start(scenario, { signal });
}
