import { experiment as rawExperiment } from '../transport/endpoint.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCENES = {
  normal: { scene: 'normal', label: '普通对照' },
  cert_untrusted: { scene: 'cert', label: '证书不受信任' },
  cert_hostname: { scene: 'cert', label: '主机名不符' },
  duplicate_request: { scene: 'duplicate_request', label: '重复请求' },
  forged_value: { scene: 'forged_value', label: '数值伪造' },
};
const FIXED = new Set(['duplicate_request', 'forged_value']);

function invalid(scenario, reason) {
  return Object.freeze({
    invalid: reason, scenario: typeof scenario === 'string' ? scenario : 'unknown',
    scene: 'normal', label: '配置无效', fixed: false, runId: null, roomId: null,
  });
}

// The isolated launcher replaces /transport/endpoint.mjs for each instance.
// A non-null experiment is a fixed local contract: malformed metadata never
// silently falls back to the ordinary page.
export function resolveExperiment(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return invalid(null, '实验信息不是对象。');
  const info = SCENES[value.scenario];
  if (!info) return invalid(value.scenario, `不支持的实验场景：${String(value.scenario ?? '') || '空'}。`);
  const runId = value.experiment_run_id ?? null;
  const roomId = value.room_id ?? null;
  const fixed = FIXED.has(value.scenario);
  if (fixed && (!UUID.test(runId ?? '') || !UUID.test(roomId ?? ''))) {
    return invalid(value.scenario, '固定实验缺少有效的运行编号或房间编号。');
  }
  if (!fixed && (runId !== null || roomId !== null)) {
    return invalid(value.scenario, '非业务实验不应绑定固定房间或运行编号。');
  }
  return Object.freeze({ invalid: null, scenario: value.scenario, scene: info.scene, label: info.label, fixed, runId, roomId });
}

export const experiment = resolveExperiment(rawExperiment);

export function shortId(value) {
  return value ? String(value).slice(0, 8).toUpperCase() : '—';
}

export function experimentBadgeText(item = experiment) {
  if (!item) return '';
  if (item.invalid) return '独立实验 · 配置无效';
  if (item.fixed) return `独立实验 · ${item.label} · RUN ${shortId(item.runId)}`;
  if (item.scene === 'cert') return `独立证书实验 · ${item.label}`;
  return '独立对照 · 普通房间';
}

export function experimentImpact(item = experiment) {
  if (!item) return '';
  if (item.invalid) return `独立实验配置无效：${item.invalid} 页面已拒绝连接。`;
  if (item.scene === 'cert') {
    return `独立证书实验：${item.label}。连接握手应失败，浏览器只报告通用传输错误，页面不判定具体证书原因；本页不会发送 Hello、加入房间或建房。`;
  }
  if (item.fixed) {
    return `独立实验：${item.label}。本页只连接本实例固定开局房间 ${shortId(item.roomId)}，加入后不能切换场景；原样重发使用同一命令编号，重复请求只返回原裁决。`;
  }
  return '独立对照实例：普通双人房。本页只连接本实例的 QUIC 端点，可正常建房或加入房间。';
}

// Verify the server's HelloAck against the immutable isolated contract before
// the page sends JoinRoom, QuickStart or any other application command.
export function helloMismatch(item, ack) {
  if (!item) return null;
  if (item.invalid) return `独立实验配置无效：${item.invalid}`;
  const ackScenario = typeof ack?.scenario === 'string' ? ack.scenario : null;
  const ackRun = ack?.experiment_run_id ?? null;
  if (ackScenario !== item.scenario || ackRun !== item.runId) {
    return `独立实验身份不匹配：连接确认的是 ${ackScenario ?? '未知场景'} / ${shortId(ackRun)}，本页要求 ${item.scenario} / ${shortId(item.runId)}。`;
  }
  return null;
}

export function joinRoomPayload(item, { mode, target, name }) {
  if (item?.fixed) {
    return { mode: 'join', target_room_id: item.roomId, display_name: name, experiment_run_id: item.runId };
  }
  return { mode, target_room_id: mode === 'join' ? target : null, display_name: name, experiment_run_id: item?.runId ?? null };
}