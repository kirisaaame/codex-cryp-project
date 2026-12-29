//! 房间服务配置。所有上限都是服务端本地决策，客户端无法协商。

use crate::chat::ChatLimits;
use sgl_domain::GameState;
use sgl_protocol::Uuid;
use std::time::Duration;

/// 单个房间队列的默认容量。满载时按 SERVER_BUSY 拒绝，不进入业务缓存。
pub const DEFAULT_QUEUE: usize = 64;
/// 同时存在的房间数上限，与 03 号协议一致。
pub const DEFAULT_MAX_ROOMS: usize = 16;
/// 每个玩家在单个房间内最多记住的命令条数。
pub const DEFAULT_COMMAND_BUDGET: usize = 8192;

#[derive(Clone, Debug)]
pub struct RoomConfig {
    /// 房间串行队列容量。
    pub queue: usize,
    /// 同时存在的房间数上限。
    pub max_rooms: usize,
    /// 每个玩家每个房间的幂等缓存条数上限。
    pub command_budget: usize,
    /// AI 队友两次动作之间的间隔。
    pub bot_delay: Duration,
    /// 进入 Aborted 后到 RoomClosed 的清理期限。
    pub abort_grace: Duration,
    /// 协作流的时间与容量上限：等待同意、限速窗口、每方向队列。
    pub chat: ChatLimits,
    /// 房内场景，遵循 03 号协议的稳定名称。
    pub scenario: &'static str,
    /// 非 normal 场景的运行编号；normal 为 None。
    pub experiment_run_id: Option<Uuid>,
    /// 固定开局状态。仅测试配置使用，普通客户端无法选择。
    pub fixture: Option<GameState>,
}

impl Default for RoomConfig {
    fn default() -> Self {
        Self {
            queue: DEFAULT_QUEUE,
            max_rooms: DEFAULT_MAX_ROOMS,
            command_budget: DEFAULT_COMMAND_BUDGET,
            bot_delay: Duration::from_millis(600),
            abort_grace: Duration::from_secs(60),
            chat: ChatLimits::default(),
            scenario: "normal",
            experiment_run_id: None,
            fixture: None,
        }
    }
}

impl RoomConfig {
    /// 构造非 normal 的业务实验实例：场景取自协议闭集，本轮运行编号由启动器给出。
    ///
    /// # Panics
    ///
    /// 场景为 `normal` 或不在协议闭集内时立即失败。
    pub fn experiment(mut self, scenario: &str, run: Uuid) -> Self {
        assert!(
            scenario != "normal",
            "normal 场景不能带实验编号，请直接使用默认配置"
        );
        self.scenario = static_scenario(scenario);
        self.experiment_run_id = Some(run);
        self
    }

    /// 从固定开局文件构造配置，场景与运行编号随状态一起固定。
    ///
    /// # Panics
    ///
    /// 场景名不在协议闭集内，或状态中的 UUID 非法时立即失败。
    pub fn fixed(mut self, state: GameState) -> Self {
        self.scenario = static_scenario(&state.scenario);
        self.experiment_run_id = state
            .experiment_run_id
            .as_deref()
            .map(|text| Uuid::parse_str(text).expect("fixture experiment_run_id"))
            .or_else(|| (self.scenario != "normal").then(Uuid::new_v4));
        self.fixture = Some(state);
        self
    }
}

fn static_scenario(name: &str) -> &'static str {
    match name {
        "normal" => "normal",
        "duplicate_request" => "duplicate_request",
        "forged_value" => "forged_value",
        other => panic!("fixed scenario must be a protocol scenario, got {other}"),
    }
}
