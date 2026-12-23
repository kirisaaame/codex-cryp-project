export const RULESET = 'coop-demo-v1';
export const CARDS = Object.freeze({
  spark_strike: { name: '火花突击', subtitle: 'SPARK STRIKE', cost: 1, kind: 'attack', amount: 6, copies: 4, description: '对敌人造成 6 点伤害。', flavor: '让微光成为破晓的第一击。', icon: 'bolt' },
  iron_guard: { name: '铁壁', subtitle: 'IRON GUARD', cost: 1, kind: 'guard', amount: 5, copies: 3, description: '为自己获得 5 点格挡。', flavor: '在风暴中，守住自己的阵线。', icon: 'shield' },
  field_mend: { name: '战地修复', subtitle: 'FIELD MEND', cost: 1, kind: 'heal', amount: 4, copies: 1, description: '为自己或存活队友恢复 4 点生命。', flavor: '下一次并肩，需要此刻的援手。', icon: 'cross' },
  heavy_pulse: { name: '重脉冲', subtitle: 'HEAVY PULSE', cost: 2, kind: 'attack', amount: 11, copies: 1, description: '对敌人造成 11 点伤害。', flavor: '积蓄，然后击穿沉默。', icon: 'pulse' },
});
export const ERROR_TEXT = {
  FRAME_TIMEOUT: '消息未在规定时间内接收完整，请重新连接。',
  UNKNOWN_FIELD: '请求包含协议不允许的字段，已拒绝。', MALFORMED_MESSAGE: '消息格式无效。',
  UNSUPPORTED_VERSION: '协议版本不兼容。', UNEXPECTED_MESSAGE: '当前连接不能处理这类消息。',
  HELLO_REQUIRED: '连接尚未初始化。', INSTANCE_MISMATCH: '服务端已重启，请重新连接。',
  NOT_JOINED: '请先创建或加入房间。', ALREADY_JOINED: '你已经在一个房间中。',
  ROOM_NOT_FOUND: '未找到房间，请检查房间 ID。', ROOM_FULL: '房间已满（最多两名玩家）。',
  NOT_ROOM_MEMBER: '此连接不属于该房间。', EXPERIMENT_MISMATCH: '实验标识不匹配。',
  RATE_LIMITED: '操作过于频繁，请稍后重试。', SERVER_BUSY: '服务端繁忙，请稍后再试。',
  COMMAND_BUDGET_EXHAUSTED: '房间命令额度已用完，请新建房间。', COMMAND_ID_CONFLICT: '同一个请求 ID 对应了不同内容，已拒绝。',
  NOT_HOST: '只有房主可以执行此操作。', NOT_READY: '需要两名玩家都准备好。',
  INVALID_PHASE: '当前阶段不能执行此操作。', LOBBY_MISMATCH: '此操作属于上一轮大厅。',
  BATTLE_MISMATCH: '此操作不属于当前战斗。', ROUND_MISMATCH: '此操作属于其他回合。',
  PLAYER_DEAD: '角色已倒下，等待队友继续。', ALREADY_ENDED: '你已经结束本回合。',
  CARD_NOT_OWNED: '这张牌不在你的手牌中。', INVALID_TARGET: '此卡牌不能选择这个目标。',
  INSUFFICIENT_ENERGY: '能量不足。', DUPLICATE_COMMAND: '重复请求已识别，没有再次执行。',
  INTERNAL_ERROR: '内部处理失败，请重新连接。', FRAME_TOO_LARGE: '消息超过大小限制。',
};
