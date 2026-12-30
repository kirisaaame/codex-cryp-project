//! 每房间的命令幂等缓存。键是玩家与命令编号，指纹覆盖整条命令。

use sgl_protocol::{Action, Command, Status};
use std::collections::HashMap;

/// 结果缓存只记住裁决，不保留命令正文。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Verdict {
    Applied,
    Rejected,
    Noop,
}

impl Verdict {
    pub(crate) fn status(self) -> Status {
        match self {
            Self::Applied => Status::Applied,
            Self::Rejected => Status::Rejected,
            Self::Noop => Status::Noop,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Cached {
    pub fingerprint: String,
    pub verdict: Verdict,
    pub code: Option<String>,
    pub revision: Option<u64>,
    /// StartBattle 的重复裁决要求战斗号未变。
    pub battle: Option<String>,
    /// RestartBattle 的重复裁决要求大厅代次未变。
    pub generation: u32,
}

pub(crate) struct Cache {
    entries: HashMap<(String, String), Cached>,
    used: HashMap<String, usize>,
    budget: usize,
}

impl Cache {
    pub(crate) fn new(budget: usize) -> Self {
        Self {
            entries: HashMap::new(),
            used: HashMap::new(),
            budget,
        }
    }

    pub(crate) fn get(&self, player: &str, command: &str) -> Option<&Cached> {
        self.entries.get(&(player.to_string(), command.to_string()))
    }

    /// 预算按玩家累计，拒绝的裁决同样占用额度；耗尽后不再缓存也不阻塞同步。
    pub(crate) fn allowed(&self, player: &str) -> bool {
        self.used.get(player).copied().unwrap_or(0) < self.budget
    }

    pub(crate) fn insert(&mut self, player: &str, command: &str, entry: Cached) {
        let key = (player.to_string(), command.to_string());
        if self.entries.insert(key, entry).is_none() {
            *self.used.entry(player.to_string()).or_insert(0) += 1;
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }
}

/// 稳定的命令指纹。解码已经规范化字段顺序，因此同一份内容得到同一字符串。
pub(crate) fn fingerprint(command: &Command) -> String {
    let action = match &command.action {
        Action::Hello { client_version } => serde_json::json!({ "hello": client_version }),
        Action::JoinRoom {
            mode,
            target_room_id,
            display_name,
            experiment_run_id,
        } => serde_json::json!({
            "join_room": [mode, target_room_id, display_name, experiment_run_id],
        }),
        Action::SetReady {
            ready,
            lobby_generation,
        } => serde_json::json!({ "set_ready": [ready, lobby_generation] }),
        Action::StartBattle { lobby_generation } => {
            serde_json::json!({ "start_battle": [lobby_generation] })
        }
        Action::PlayCard {
            card_instance_id,
            target,
        } => serde_json::json!({
            "play_card": [card_instance_id, target.kind, target.entity_id],
        }),
        Action::EndTurn {} => serde_json::json!({ "end_turn": [] }),
        Action::RestartBattle {} => serde_json::json!({ "restart_battle": [] }),
        Action::SyncState {} => serde_json::json!({ "sync_state": [] }),
        Action::LeaveRoom {} => serde_json::json!({ "leave_room": [] }),
    };
    serde_json::json!({
        "version": command.protocol_version,
        "command": command.command_id,
        "instance": command.server_instance_id,
        "room": command.room_id,
        "battle": command.battle_id,
        "round": command.round,
        "action": action,
    })
    .to_string()
}
