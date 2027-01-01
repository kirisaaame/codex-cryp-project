//! 单房间状态机：身份、裁决、幂等缓存、广播与 AI 触发条件。
//!
//! 房间不直接接触网络；所有投递都经过 `Sink`，因此同一套裁决可以在
//! mock 连接上完整覆盖。

use crate::cache::{Cache, Cached, Verdict, fingerprint};
use crate::chat::{Chat, ChatLimits};
use crate::project;
use crate::service::Sink;
use sgl_domain::{
    ActorContext, BattleCommand, CommandContext, GameState, IdSource, Phase, Player, Rng,
    RuleError, Target, TargetKind, apply_command, restart_battle, start_battle,
};
use sgl_protocol::{
    Action, Body, Command, Original, Snapshot, StateUpdate, Status, TeachingEvent, Uuid,
};
use std::collections::HashMap;
use std::sync::Arc;

/// 不进入缓存的失败码：它们要么来自队列或编号冲突，要么依赖当前战斗。
const UNCACHED: [&str; 4] = [
    "COMMAND_BUDGET_EXHAUSTED",
    "BATTLE_MISMATCH",
    "LOBBY_MISMATCH",
    "COMMAND_ID_CONFLICT",
];

pub(crate) struct Decision {
    pub status: Status,
    pub code: Option<String>,
    pub original: Option<Original>,
    pub events: Vec<TeachingEvent>,
    broadcast_reason: Option<&'static str>,
}

impl Decision {
    fn rejected(code: &str, original: Option<Original>, events: Vec<TeachingEvent>) -> Self {
        Self {
            status: Status::Rejected,
            code: Some(code.to_string()),
            original,
            events,
            broadcast_reason: None,
        }
    }
}

pub(crate) struct Room {
    pub state: GameState,
    pub cache: Cache,
    /// 协作流：成员资格、代次绑定、转发资格与回收都在房间内完成。
    pub chat: Chat,
    /// 每个玩家当前绑定的连接。AI 座位没有 sink，广播自然不会触及。
    pub sinks: HashMap<String, Arc<dyn Sink>>,
    /// 协作流第二通道的写句柄，按座位索引。每次入站 `handle_chat` 带来的 Peer
    /// 只对当次流有效：换流后旧句柄写不进去，等下一个入站帧刷新。
    pub chat_sinks: [Option<Arc<dyn Sink>>; 2],
    /// 该座位当前绑定的协作流编号，按座位索引。`chat_closed` 只认这一条流：
    /// 迟到的旧流通知与重复通知都不会结束新会话。
    pub chat_streams: [Option<u64>; 2],
    /// 固定开局：玩家按座位顺序绑定既有身份，入房不改变回合。
    pub fixed: bool,
}

/// 新大厅玩家。战斗数值在大厅阶段全部为零，由领域开战时填充。
pub(crate) fn new_player(
    player_id: String,
    seat: u8,
    display_name: String,
    bot: bool,
    ready: bool,
) -> Player {
    Player {
        player_id,
        seat,
        display_name,
        ready,
        connected: true,
        bot,
        hp: 0,
        max_hp: 0,
        energy: 0,
        block: 0,
        ended_turn: false,
        hand: Vec::new(),
        draw: Vec::new(),
        discard: Vec::new(),
    }
}

impl Room {
    pub(crate) fn lobby(
        room_id: Uuid,
        scenario: &str,
        experiment_run_id: Option<Uuid>,
        budget: usize,
        chat: ChatLimits,
    ) -> Self {
        Self {
            state: GameState {
                room_id: room_id.to_string(),
                revision: 0,
                lobby_generation: 1,
                host_player_id: String::new(),
                scenario: scenario.to_string(),
                experiment_run_id: experiment_run_id.map(|id| id.to_string()),
                ruleset_version: sgl_domain::RULESET.to_string(),
                phase: Phase::Waiting,
                round: None,
                battle_id: None,
                enemy: None,
                players: Vec::new(),
                log: Vec::new(),
            },
            cache: Cache::new(budget),
            chat: Chat::new(chat),
            sinks: HashMap::new(),
            chat_sinks: [None, None],
            chat_streams: [None, None],
            fixed: false,
        }
    }

    pub(crate) fn fixed(state: GameState, budget: usize, chat: ChatLimits) -> Self {
        Self {
            cache: Cache::new(budget),
            chat: Chat::new(chat),
            state,
            sinks: HashMap::new(),
            chat_sinks: [None, None],
            chat_streams: [None, None],
            fixed: true,
        }
    }

    pub(crate) fn room_id(&self) -> Option<Uuid> {
        Uuid::parse_str(&self.state.room_id).ok()
    }

    pub(crate) fn battle_id(&self) -> Option<Uuid> {
        self.state
            .battle_id
            .as_deref()
            .and_then(|text| Uuid::parse_str(text).ok())
    }

    pub(crate) fn snapshot(&self, viewer: &str) -> Snapshot {
        project::snapshot(&self.state, viewer)
    }

    /// 向除 `except` 外的所有真人推送同一原因的投影。AI 没有 sink。
    pub(crate) fn broadcast(&self, except: Option<&str>, reason: &str) {
        for (player, sink) in &self.sinks {
            if except == Some(player.as_str()) {
                continue;
            }
            let snapshot = Box::new(self.snapshot(player));
            let _ = sink.send(
                None,
                Body::StateUpdate(StateUpdate {
                    reason: reason.to_string(),
                    snapshot,
                }),
            );
        }
    }

    /// 固定开局里下一个尚未绑定的座位。
    pub(crate) fn free_fixed_seat(&self) -> Option<String> {
        self.state
            .players
            .iter()
            .map(|player| player.player_id.clone())
            .find(|player| !self.sinks.contains_key(player))
    }

    /// AI 是否应当接管本回合：战斗进行中，AI 活着而所有真人都已结束或倒下。
    pub(crate) fn needs_bot(&self) -> bool {
        if self.state.phase != Phase::PlayerPhase {
            return false;
        }
        if !self
            .state
            .players
            .iter()
            .any(|player| player.bot && player.hp > 0 && !player.ended_turn)
        {
            return false;
        }
        self.state
            .players
            .iter()
            .find(|player| !player.bot)
            .is_none_or(|human| human.hp <= 0 || human.ended_turn)
    }

    fn event(
        &self,
        command: Uuid,
        node: &str,
        outcome: &str,
        code: Option<&str>,
        sequence: u16,
    ) -> TeachingEvent {
        project::event(
            Some(command),
            Some(&self.state.room_id),
            self.state.battle_id.as_deref(),
            node,
            outcome,
            code,
            sequence,
        )
    }

    /// 校验并提交一条战斗命令。失败时不修改状态，但仍写入被拒绝的裁决缓存。
    pub(crate) fn apply(
        &mut self,
        actor: &str,
        command: &Command,
        rng: &mut dyn Rng,
        ids: &mut dyn IdSource,
    ) -> Decision {
        self.apply_observed(actor, command, rng, ids, |_| {})
    }

    /// 所有裁决都先返回到同一边界。此时缓存和版本已确定，双方快照尚未投影。
    pub(crate) fn apply_observed(
        &mut self,
        actor: &str,
        command: &Command,
        rng: &mut dyn Rng,
        ids: &mut dyn IdSource,
        decided: impl FnOnce(&Status),
    ) -> Decision {
        let decision = self.decide(actor, command, rng, ids);
        decided(&decision.status);
        if let Some(reason) = decision.broadcast_reason {
            self.broadcast(Some(actor), reason);
        }
        decision
    }

    fn decide(
        &mut self,
        actor: &str,
        command: &Command,
        rng: &mut dyn Rng,
        ids: &mut dyn IdSource,
    ) -> Decision {
        let command_id = command.command_id;
        let command_text = command_id.to_string();
        let mut events = vec![self.event(command_id, "decode", "passed", None, 0)];
        let fingerprint = fingerprint(command);
        let cached = self.cache.get(actor, &command_text).cloned();

        let battle_matches = self.battle_id() == command.battle_id;
        let repeat_restart = cached.as_ref().is_some_and(|entry| {
            entry.verdict == Verdict::Applied
                && entry.fingerprint == fingerprint
                && self.state.battle_id.is_none()
                && entry.generation == self.state.lobby_generation
        });
        let authorized = match &command.action {
            Action::PlayCard { .. } | Action::EndTurn {} => battle_matches,
            Action::SetReady {
                lobby_generation, ..
            }
            | Action::StartBattle { lobby_generation } => {
                *lobby_generation == self.state.lobby_generation
            }
            Action::RestartBattle {} => battle_matches || repeat_restart,
            _ => false,
        };
        if !authorized {
            let code = match &command.action {
                Action::PlayCard { .. } | Action::EndTurn {} | Action::RestartBattle {} => {
                    "BATTLE_MISMATCH"
                }
                Action::SetReady { .. } | Action::StartBattle { .. } => "LOBBY_MISMATCH",
                _ => "INVALID_PHASE",
            };
            events.push(self.event(command_id, "authorize", "rejected", Some(code), 1));
            return Decision::rejected(code, None, events);
        }
        events.push(self.event(command_id, "authorize", "passed", None, 1));

        if let Some(entry) = cached {
            if entry.fingerprint != fingerprint {
                events.push(self.event(
                    command_id,
                    "dedup",
                    "rejected",
                    Some("COMMAND_ID_CONFLICT"),
                    2,
                ));
                return Decision::rejected("COMMAND_ID_CONFLICT", None, events);
            }
            if matches!(command.action, Action::StartBattle { .. })
                && entry.verdict == Verdict::Applied
                && entry.battle != self.state.battle_id
            {
                events.push(self.event(command_id, "dedup", "rejected", Some("LOBBY_MISMATCH"), 2));
                return Decision::rejected("LOBBY_MISMATCH", None, events);
            }
            events.push(self.event(command_id, "dedup", "info", Some("DUPLICATE_COMMAND"), 2));
            return Decision {
                status: Status::Duplicate,
                code: Some("DUPLICATE_COMMAND".to_string()),
                original: Some(Original {
                    status: entry.verdict.status(),
                    code: entry.code.clone(),
                    committed_revision: entry.revision,
                }),
                events,
                broadcast_reason: None,
            };
        }
        if !self.cache.allowed(actor) {
            events.push(self.event(
                command_id,
                "dedup",
                "rejected",
                Some("COMMAND_BUDGET_EXHAUSTED"),
                2,
            ));
            return Decision::rejected("COMMAND_BUDGET_EXHAUSTED", None, events);
        }
        events.push(self.event(command_id, "dedup", "passed", None, 2));

        let before_round = self.state.round;
        let mut next = self.state.clone();
        let mut noop = false;
        let outcome: Result<&'static str, String> = (|| match &command.action {
            Action::SetReady { ready, .. } => {
                if next.phase != Phase::Waiting {
                    return Err("INVALID_PHASE".to_string());
                }
                let player = next
                    .player_mut(actor)
                    .ok_or_else(|| "PLAYER_DEAD".to_string())?;
                noop = player.ready == *ready;
                player.ready = *ready;
                if !noop {
                    next.revision += 1;
                }
                Ok("ready")
            }
            Action::StartBattle { .. } => {
                if next.host_player_id != actor {
                    return Err("NOT_HOST".to_string());
                }
                if next.phase != Phase::Waiting {
                    return Err("INVALID_PHASE".to_string());
                }
                if next.players.len() != 2
                    || !next
                        .players
                        .iter()
                        .all(|player| player.ready && player.connected)
                {
                    return Err("NOT_READY".to_string());
                }
                let result = start_battle(
                    &next,
                    &ActorContext {
                        player_id: actor,
                        command_id: &command_text,
                    },
                    rng,
                    ids,
                )
                .map_err(rule_code)?;
                next = result.state;
                Ok("battle_started")
            }
            Action::RestartBattle {} => {
                if next.host_player_id != actor {
                    return Err("NOT_HOST".to_string());
                }
                if !matches!(next.phase, Phase::Victory | Phase::Defeat) {
                    return Err("INVALID_PHASE".to_string());
                }
                if next.lobby_generation == u32::MAX {
                    return Err("INVALID_PHASE".to_string());
                }
                let result = restart_battle(
                    &next,
                    &ActorContext {
                        player_id: actor,
                        command_id: &command_text,
                    },
                )
                .map_err(rule_code)?;
                next = result.state;
                Ok("restarted")
            }
            Action::PlayCard {
                card_instance_id,
                target,
            } => {
                let kind = match target.kind.as_str() {
                    "enemy" => TargetKind::Enemy,
                    "self" => TargetKind::SelfPlayer,
                    _ => TargetKind::Player,
                };
                let battle = command
                    .battle_id
                    .map(|id| id.to_string())
                    .unwrap_or_default();
                let result = apply_command(
                    &next,
                    &BattleCommand::PlayCard {
                        card_instance_id: card_instance_id.to_string(),
                        target: Target {
                            kind,
                            entity_id: target.entity_id.to_string(),
                        },
                    },
                    &CommandContext {
                        player_id: actor,
                        battle_id: &battle,
                        round: command.round.unwrap_or(0),
                        command_id: &command_text,
                    },
                    rng,
                    ids,
                )
                .map_err(rule_code)?;
                next = result.state;
                Ok("card_played")
            }
            Action::EndTurn {} => {
                let battle = command
                    .battle_id
                    .map(|id| id.to_string())
                    .unwrap_or_default();
                let result = apply_command(
                    &next,
                    &BattleCommand::EndTurn,
                    &CommandContext {
                        player_id: actor,
                        battle_id: &battle,
                        round: command.round.unwrap_or(0),
                        command_id: &command_text,
                    },
                    rng,
                    ids,
                )
                .map_err(rule_code)?;
                next = result.state;
                Ok(if next.round != before_round {
                    "round_advanced"
                } else {
                    "turn_ended"
                })
            }
            _ => Err("INVALID_PHASE".to_string()),
        })();

        match outcome {
            Err(code) => {
                events.push(self.event(command_id, "rule_check", "rejected", Some(&code), 3));
                if self.cache.allowed(actor) && !UNCACHED.contains(&code.as_str()) {
                    self.cache.insert(
                        actor,
                        &command_text,
                        Cached {
                            fingerprint,
                            verdict: Verdict::Rejected,
                            code: Some(code.clone()),
                            revision: None,
                            battle: next.battle_id.clone(),
                            generation: next.lobby_generation,
                        },
                    );
                }
                Decision::rejected(&code, None, events)
            }
            Ok(reason) => {
                events.push(self.event(command_id, "rule_check", "passed", None, 3));
                self.state = next;
                let verdict = if noop {
                    Verdict::Noop
                } else {
                    Verdict::Applied
                };
                if !noop {
                    events.push(self.event(command_id, "state_commit", "passed", None, 4));
                }
                self.cache.insert(
                    actor,
                    &command_text,
                    Cached {
                        fingerprint,
                        verdict,
                        code: None,
                        revision: Some(self.state.revision),
                        battle: self.state.battle_id.clone(),
                        generation: self.state.lobby_generation,
                    },
                );
                Decision {
                    status: verdict.status(),
                    code: None,
                    original: None,
                    events,
                    broadcast_reason: (!noop).then_some(reason),
                }
            }
        }
    }
}

fn rule_code(error: RuleError) -> String {
    error.code().as_str().to_string()
}

/// 生产随机源。种子取自操作系统熵（UUID v4），仅供洗牌使用。
pub(crate) struct Entropy(u64);

impl Entropy {
    pub(crate) fn new() -> Self {
        let seed = Uuid::new_v4();
        let bytes = seed.as_bytes();
        let mut value = [0_u8; 8];
        value.copy_from_slice(&bytes[..8]);
        Self(u64::from_le_bytes(value) | 1)
    }
}

impl Rng for Entropy {
    fn below(&mut self, upper: usize) -> usize {
        if upper <= 1 {
            return 0;
        }
        let mut state = self.0;
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        self.0 = state;
        (state % upper as u64) as usize
    }
}

/// 生产 ID 源：卡牌实例、战斗号与事件号都使用 UUID v4。
pub(crate) struct UuidSource;

impl IdSource for UuidSource {
    fn next_id(&mut self) -> String {
        Uuid::new_v4().to_string()
    }
}
