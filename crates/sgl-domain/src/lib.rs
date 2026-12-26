//! 与线上协议解耦的权威战斗领域状态。
//!
//! 本 crate 不依赖网络、文件系统或时钟；卡牌实例 ID、战斗 ID 和随机源都由调用方注入。
//! 房间层负责连接身份、幂等缓存和快照广播，本 crate 只负责规则判定与状态提交。

pub mod cards;
pub mod model;
pub mod rng;
pub mod rules;
pub mod snapshot;

pub use cards::{CARD_DEFS, CardDef, CardKind, RULESET};
pub use model::{ActionLog, CardRef, Enemy, GameState, Phase, Player};
pub use rng::{IdSource, Rng};
pub use rules::{
    ActorContext, BattleCommand, CommandContext, CommandResult, ErrorCode, MAX_ROUND, RuleError,
    Target, TargetKind, apply_command, restart_battle, start_battle,
};
pub use snapshot::{PlayerView, Snapshot, snapshot};
