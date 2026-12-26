use serde::{Deserialize, Serialize};

use crate::cards::RULESET;

/// 战斗阶段。线上协议只发送这些稳定名称。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Phase {
    Waiting,
    PlayerPhase,
    Victory,
    Defeat,
    Aborted,
    Closed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardRef {
    pub card_instance_id: String,
    pub definition_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Enemy {
    pub entity_id: String,
    pub definition_id: String,
    pub hp: i32,
    pub max_hp: i32,
    #[serde(default)]
    pub block: i32,
    pub intent_damage: i32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Player {
    pub player_id: String,
    pub seat: u8,
    pub display_name: String,
    #[serde(default)]
    pub ready: bool,
    #[serde(default)]
    pub connected: bool,
    #[serde(default)]
    pub bot: bool,
    pub hp: i32,
    pub max_hp: i32,
    pub energy: i32,
    #[serde(default)]
    pub block: i32,
    #[serde(default)]
    pub ended_turn: bool,
    #[serde(default)]
    pub hand: Vec<CardRef>,
    #[serde(default)]
    pub draw: Vec<CardRef>,
    #[serde(default)]
    pub discard: Vec<CardRef>,
}

/// 公开动作日志。与 `PublicAction` 一致，不包含手牌或完整命令。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionLog {
    pub event_id: String,
    pub trace_id: String,
    pub revision: u64,
    pub kind: String,
    pub actor_id: Option<String>,
    pub target_id: Option<String>,
    pub card_definition_id: Option<String>,
    pub amount: Option<i32>,
}

fn default_scenario() -> String {
    "normal".to_string()
}

fn default_ruleset() -> String {
    RULESET.to_string()
}

/// 房间内的完整战斗状态。房间元数据仅用于快照投影。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GameState {
    pub room_id: String,
    pub revision: u64,
    pub lobby_generation: u32,
    #[serde(default)]
    pub host_player_id: String,
    #[serde(default = "default_scenario")]
    pub scenario: String,
    #[serde(default)]
    pub experiment_run_id: Option<String>,
    #[serde(default = "default_ruleset")]
    pub ruleset_version: String,
    pub phase: Phase,
    #[serde(default)]
    pub round: Option<u32>,
    #[serde(default)]
    pub battle_id: Option<String>,
    #[serde(default)]
    pub enemy: Option<Enemy>,
    pub players: Vec<Player>,
    #[serde(default)]
    pub log: Vec<ActionLog>,
}

impl GameState {
    pub fn player(&self, player_id: &str) -> Option<&Player> {
        self.players
            .iter()
            .find(|player| player.player_id == player_id)
    }

    pub fn player_mut(&mut self, player_id: &str) -> Option<&mut Player> {
        self.players
            .iter_mut()
            .find(|player| player.player_id == player_id)
    }

    pub fn has_active_battle(&self) -> bool {
        self.battle_id.is_some()
    }
}
