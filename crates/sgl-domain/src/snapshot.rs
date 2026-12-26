use serde::{Deserialize, Serialize};

use crate::cards::RULESET;
use crate::model::{ActionLog, CardRef, Enemy, GameState};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlayerView {
    pub player_id: String,
    pub seat: u8,
    pub display_name: String,
    pub ready: bool,
    pub connected: bool,
    pub hp: i32,
    pub max_hp: i32,
    pub energy: i32,
    pub block: i32,
    pub ended_turn: bool,
    pub draw_count: usize,
    pub hand_count: usize,
    pub discard_count: usize,
}

/// 单个连接可见的状态投影。队友手牌只暴露数量。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub room_id: String,
    pub revision: u64,
    pub lobby_generation: u32,
    pub host_player_id: String,
    pub viewer_player_id: String,
    pub scenario: String,
    pub experiment_run_id: Option<String>,
    pub ruleset_version: String,
    pub phase: crate::model::Phase,
    pub battle_id: Option<String>,
    pub round: Option<u32>,
    pub players: Vec<PlayerView>,
    pub self_hand: Vec<CardRef>,
    pub enemy: Option<Enemy>,
    pub public_log: Vec<ActionLog>,
}

pub fn snapshot(state: &GameState, viewer: &str) -> Snapshot {
    let active = state.has_active_battle();
    let self_hand = if active {
        state
            .player(viewer)
            .map(|player| player.hand.clone())
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    Snapshot {
        room_id: state.room_id.clone(),
        revision: state.revision,
        lobby_generation: state.lobby_generation,
        host_player_id: state.host_player_id.clone(),
        viewer_player_id: viewer.to_string(),
        scenario: state.scenario.clone(),
        experiment_run_id: state.experiment_run_id.clone(),
        ruleset_version: RULESET.to_string(),
        phase: state.phase,
        battle_id: state.battle_id.clone(),
        round: state.round,
        players: state
            .players
            .iter()
            .map(|player| PlayerView {
                player_id: player.player_id.clone(),
                seat: player.seat,
                display_name: player.display_name.clone(),
                ready: player.ready,
                connected: player.connected,
                hp: if active { player.hp } else { 0 },
                max_hp: if active { player.max_hp } else { 0 },
                energy: if active { player.energy } else { 0 },
                block: if active { player.block } else { 0 },
                ended_turn: active && player.ended_turn,
                draw_count: if active { player.draw.len() } else { 0 },
                hand_count: if active { player.hand.len() } else { 0 },
                discard_count: if active { player.discard.len() } else { 0 },
            })
            .collect(),
        self_hand,
        enemy: if active { state.enemy.clone() } else { None },
        public_log: if active {
            state.log.clone()
        } else {
            Vec::new()
        },
    }
}
