use std::fmt;

use crate::cards::{self, CardKind};
use crate::model::{ActionLog, CardRef, Enemy, GameState, Phase, Player};
use crate::rng::{IdSource, Rng};

/// 回合上限，与 03 号协议和 Node 领域实现一致。
pub const MAX_ROUND: u32 = 1_000_000;

const HAND_SIZE: usize = 5;
const PLAYER_HP: i32 = 40;
const ENEMY_HP: i32 = 60;
const ENEMY_INTENT: i32 = 6;
const LOG_LIMIT: usize = 50;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    InvalidPhase,
    BattleMismatch,
    RoundMismatch,
    PlayerDead,
    AlreadyEnded,
    CardNotOwned,
    InvalidTarget,
    InsufficientEnergy,
    NotHost,
    NotReady,
}

impl ErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidPhase => "INVALID_PHASE",
            Self::BattleMismatch => "BATTLE_MISMATCH",
            Self::RoundMismatch => "ROUND_MISMATCH",
            Self::PlayerDead => "PLAYER_DEAD",
            Self::AlreadyEnded => "ALREADY_ENDED",
            Self::CardNotOwned => "CARD_NOT_OWNED",
            Self::InvalidTarget => "INVALID_TARGET",
            Self::InsufficientEnergy => "INSUFFICIENT_ENERGY",
            Self::NotHost => "NOT_HOST",
            Self::NotReady => "NOT_READY",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuleError {
    code: ErrorCode,
}

impl RuleError {
    pub const fn new(code: ErrorCode) -> Self {
        Self { code }
    }

    pub const fn code(&self) -> ErrorCode {
        self.code
    }
}

impl fmt::Display for RuleError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code.as_str())
    }
}

impl std::error::Error for RuleError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetKind {
    Enemy,
    SelfPlayer,
    Player,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub kind: TargetKind,
    pub entity_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BattleCommand {
    PlayCard {
        card_instance_id: String,
        target: Target,
    },
    EndTurn,
}

pub struct CommandContext<'a> {
    pub player_id: &'a str,
    pub battle_id: &'a str,
    pub round: u32,
    pub command_id: &'a str,
}

pub struct ActorContext<'a> {
    pub player_id: &'a str,
    pub command_id: &'a str,
}

/// 成功提交后的新状态和本次命令产生的事件。失败时原状态不会被修改。
#[derive(Debug)]
pub struct CommandResult {
    pub state: GameState,
    pub events: Vec<ActionLog>,
}

fn ensure(condition: bool, code: ErrorCode) -> Result<(), RuleError> {
    if condition {
        Ok(())
    } else {
        Err(RuleError::new(code))
    }
}

fn shuffle(cards: Vec<CardRef>, rng: &mut dyn Rng) -> Vec<CardRef> {
    let mut copy = cards;
    for index in (1..copy.len()).rev() {
        let other = rng.below(index + 1);
        copy.swap(index, other);
    }
    copy
}

fn deck(ids: &mut dyn IdSource) -> Vec<CardRef> {
    let mut cards = Vec::new();
    for definition in cards::CARD_DEFS {
        for _ in 0..definition.copies {
            cards.push(CardRef {
                card_instance_id: ids.next_id(),
                definition_id: definition.definition_id.to_string(),
            });
        }
    }
    cards
}

#[allow(clippy::too_many_arguments)]
fn push_log(
    state: &mut GameState,
    revision: u64,
    command_id: &str,
    kind: &str,
    actor_id: Option<&str>,
    target_id: Option<&str>,
    card_definition_id: Option<&str>,
    amount: Option<i32>,
    ids: &mut dyn IdSource,
) {
    state.log.push(ActionLog {
        event_id: ids.next_id(),
        trace_id: command_id.to_string(),
        revision,
        kind: kind.to_string(),
        actor_id: actor_id.map(str::to_string),
        target_id: target_id.map(str::to_string),
        card_definition_id: card_definition_id.map(str::to_string),
        amount,
    });
    let excess = state.log.len().saturating_sub(LOG_LIMIT);
    if excess > 0 {
        state.log.drain(0..excess);
    }
}

fn damage(hp: &mut i32, block: &mut i32, amount: i32) {
    let absorbed = (*block).min(amount);
    *block -= absorbed;
    *hp = (*hp - (amount - absorbed)).max(0);
}

fn begin_round(state: &mut GameState, command_id: &str, rng: &mut dyn Rng, ids: &mut dyn IdSource) {
    let revision = state.revision + 1;
    for player in &mut state.players {
        player.block = 0;
        player.energy = if player.hp > 0 { 3 } else { 0 };
        player.ended_turn = player.hp == 0;
        if player.hp <= 0 {
            continue;
        }
        while player.hand.len() < HAND_SIZE {
            if player.draw.is_empty() {
                player.draw = shuffle(std::mem::take(&mut player.discard), rng);
            }
            let Some(card) = player.draw.pop() else {
                break;
            };
            player.hand.push(card);
        }
    }
    push_log(
        state,
        revision,
        command_id,
        "round_started",
        None,
        None,
        None,
        None,
        ids,
    );
}

/// 从等待阶段开始一场新战斗。调用方负责确认房间已经满员并准备好。
pub fn start_battle(
    state: &GameState,
    actor: &ActorContext<'_>,
    rng: &mut dyn Rng,
    ids: &mut dyn IdSource,
) -> Result<CommandResult, RuleError> {
    ensure(state.phase == Phase::Waiting, ErrorCode::InvalidPhase)?;
    ensure(
        state.host_player_id.is_empty() || state.host_player_id == actor.player_id,
        ErrorCode::NotHost,
    )?;
    ensure(state.players.len() == 2, ErrorCode::NotReady)?;

    let mut next = state.clone();
    next.battle_id = Some(ids.next_id());
    next.round = Some(1);
    next.phase = Phase::PlayerPhase;
    next.log.clear();
    next.enemy = Some(Enemy {
        entity_id: ids.next_id(),
        definition_id: "training_guard".to_string(),
        hp: ENEMY_HP,
        max_hp: ENEMY_HP,
        block: 0,
        intent_damage: ENEMY_INTENT,
    });
    for player in &mut next.players {
        player.hp = PLAYER_HP;
        player.max_hp = PLAYER_HP;
        player.energy = 3;
        player.block = 0;
        player.ended_turn = false;
        player.draw = shuffle(deck(ids), rng);
        player.hand.clear();
        player.discard.clear();
    }
    begin_round(&mut next, actor.command_id, rng, ids);
    next.revision += 1;
    Ok(CommandResult {
        events: next.log.clone(),
        state: next,
    })
}

/// 从已结算的战斗回到大厅。只允许 Victory / Defeat，与房间层一致。
pub fn restart_battle(
    state: &GameState,
    actor: &ActorContext<'_>,
) -> Result<CommandResult, RuleError> {
    ensure(
        state.host_player_id.is_empty() || state.host_player_id == actor.player_id,
        ErrorCode::NotHost,
    )?;
    ensure(
        matches!(state.phase, Phase::Victory | Phase::Defeat),
        ErrorCode::InvalidPhase,
    )?;
    ensure(state.lobby_generation < u32::MAX, ErrorCode::InvalidPhase)?;

    let mut next = state.clone();
    next.phase = Phase::Waiting;
    next.battle_id = None;
    next.round = None;
    next.enemy = None;
    next.log.clear();
    next.lobby_generation += 1;
    for player in &mut next.players {
        player.hp = 0;
        player.max_hp = 0;
        player.energy = 0;
        player.block = 0;
        player.ended_turn = false;
        player.draw.clear();
        player.hand.clear();
        player.discard.clear();
        player.ready = player.bot;
    }
    next.revision += 1;
    Ok(CommandResult {
        state: next,
        events: Vec::new(),
    })
}

/// 校验并提交一条战斗命令。所有失败都在克隆副本上返回，原状态保持不变。
pub fn apply_command(
    state: &GameState,
    command: &BattleCommand,
    context: &CommandContext<'_>,
    rng: &mut dyn Rng,
    ids: &mut dyn IdSource,
) -> Result<CommandResult, RuleError> {
    ensure(state.phase == Phase::PlayerPhase, ErrorCode::InvalidPhase)?;
    ensure(
        state.battle_id.as_deref() == Some(context.battle_id),
        ErrorCode::BattleMismatch,
    )?;
    ensure(state.round == Some(context.round), ErrorCode::RoundMismatch)?;
    {
        let player = state
            .player(context.player_id)
            .ok_or_else(|| RuleError::new(ErrorCode::PlayerDead))?;
        ensure(player.hp > 0, ErrorCode::PlayerDead)?;
        ensure(!player.ended_turn, ErrorCode::AlreadyEnded)?;
    }

    let mut next = state.clone();
    let commit_revision = next.revision + 1;

    match command {
        BattleCommand::PlayCard {
            card_instance_id,
            target,
        } => {
            let (index, card) = {
                let player = next
                    .player(context.player_id)
                    .ok_or_else(|| RuleError::new(ErrorCode::PlayerDead))?;
                let index = player
                    .hand
                    .iter()
                    .position(|card| card.card_instance_id == *card_instance_id)
                    .ok_or_else(|| RuleError::new(ErrorCode::CardNotOwned))?;
                (index, player.hand[index].clone())
            };
            let definition = cards::definition(&card.definition_id)
                .ok_or_else(|| RuleError::new(ErrorCode::CardNotOwned))?;

            match definition.kind {
                CardKind::Attack => {
                    let enemy = next
                        .enemy
                        .as_ref()
                        .ok_or_else(|| RuleError::new(ErrorCode::InvalidTarget))?;
                    ensure(
                        target.kind == TargetKind::Enemy
                            && enemy.entity_id == target.entity_id
                            && enemy.hp > 0,
                        ErrorCode::InvalidTarget,
                    )?;
                }
                CardKind::Guard => ensure(
                    target.kind == TargetKind::SelfPlayer && target.entity_id == context.player_id,
                    ErrorCode::InvalidTarget,
                )?,
                CardKind::Heal => {
                    ensure(
                        matches!(target.kind, TargetKind::SelfPlayer | TargetKind::Player),
                        ErrorCode::InvalidTarget,
                    )?;
                    let receiver = next
                        .player(&target.entity_id)
                        .ok_or_else(|| RuleError::new(ErrorCode::InvalidTarget))?;
                    ensure(
                        receiver.hp > 0
                            && (target.kind != TargetKind::SelfPlayer
                                || receiver.player_id == context.player_id),
                        ErrorCode::InvalidTarget,
                    )?;
                }
            }

            {
                let player = next
                    .player_mut(context.player_id)
                    .ok_or_else(|| RuleError::new(ErrorCode::PlayerDead))?;
                ensure(
                    player.energy >= definition.cost,
                    ErrorCode::InsufficientEnergy,
                )?;
                player.energy -= definition.cost;
                let played = player.hand.remove(index);
                player.discard.push(played);
            }
            push_log(
                &mut next,
                commit_revision,
                context.command_id,
                "card_played",
                Some(context.player_id),
                Some(&target.entity_id),
                Some(&card.definition_id),
                None,
                ids,
            );

            match definition.kind {
                CardKind::Attack => {
                    if let Some(enemy) = next.enemy.as_mut() {
                        damage(&mut enemy.hp, &mut enemy.block, definition.amount);
                    }
                    push_log(
                        &mut next,
                        commit_revision,
                        context.command_id,
                        "damage",
                        Some(context.player_id),
                        Some(&target.entity_id),
                        Some(&card.definition_id),
                        Some(definition.amount),
                        ids,
                    );
                }
                CardKind::Guard => {
                    let player = next
                        .player_mut(context.player_id)
                        .ok_or_else(|| RuleError::new(ErrorCode::PlayerDead))?;
                    player.block = (player.block + definition.amount).min(999);
                    push_log(
                        &mut next,
                        commit_revision,
                        context.command_id,
                        "block",
                        Some(context.player_id),
                        Some(&target.entity_id),
                        Some(&card.definition_id),
                        Some(definition.amount),
                        ids,
                    );
                }
                CardKind::Heal => {
                    let receiver = next
                        .player_mut(&target.entity_id)
                        .ok_or_else(|| RuleError::new(ErrorCode::InvalidTarget))?;
                    receiver.hp = (receiver.hp + definition.amount).min(receiver.max_hp);
                    push_log(
                        &mut next,
                        commit_revision,
                        context.command_id,
                        "heal",
                        Some(context.player_id),
                        Some(&target.entity_id),
                        Some(&card.definition_id),
                        Some(definition.amount),
                        ids,
                    );
                }
            }

            if next.enemy.as_ref().is_some_and(|enemy| enemy.hp == 0) {
                next.phase = Phase::Victory;
                push_log(
                    &mut next,
                    commit_revision,
                    context.command_id,
                    "victory",
                    None,
                    None,
                    None,
                    None,
                    ids,
                );
            }
        }
        BattleCommand::EndTurn => {
            next.player_mut(context.player_id)
                .ok_or_else(|| RuleError::new(ErrorCode::PlayerDead))?
                .ended_turn = true;
            push_log(
                &mut next,
                commit_revision,
                context.command_id,
                "end_turn",
                Some(context.player_id),
                None,
                None,
                None,
                ids,
            );

            let all_finished = next
                .players
                .iter()
                .all(|player| player.ended_turn || player.hp == 0);
            if all_finished {
                let enemy_id = next.enemy.as_ref().map(|enemy| enemy.entity_id.clone());
                for index in 0..next.players.len() {
                    let hand = std::mem::take(&mut next.players[index].hand);
                    next.players[index].discard.extend(hand);
                    if next.players[index].hp <= 0 {
                        continue;
                    }
                    let player = &mut next.players[index];
                    damage(&mut player.hp, &mut player.block, ENEMY_INTENT);
                    let player_id = player.player_id.clone();
                    push_log(
                        &mut next,
                        commit_revision,
                        context.command_id,
                        "enemy_action",
                        enemy_id.as_deref(),
                        Some(&player_id),
                        None,
                        Some(ENEMY_INTENT),
                        ids,
                    );
                    if next.players[index].hp == 0 {
                        next.players[index].energy = 0;
                        next.players[index].ended_turn = true;
                    }
                }

                if next.players.iter().all(|player| player.hp == 0) {
                    next.phase = Phase::Defeat;
                    push_log(
                        &mut next,
                        commit_revision,
                        context.command_id,
                        "defeat",
                        None,
                        None,
                        None,
                        None,
                        ids,
                    );
                } else if next.round.unwrap_or(0) >= MAX_ROUND {
                    next.phase = Phase::Aborted;
                    push_log(
                        &mut next,
                        commit_revision,
                        context.command_id,
                        "aborted",
                        None,
                        None,
                        None,
                        None,
                        ids,
                    );
                } else {
                    next.round = Some(next.round.unwrap_or(0) + 1);
                    begin_round(&mut next, context.command_id, rng, ids);
                }
            }
        }
    }

    next.revision = commit_revision;
    // 同一 command_id 可能被不同玩家复用，必须同时限定本次提交的 revision，
    // 否则会把上一提交留下的同编号日志一并返回。
    let events = next
        .log
        .iter()
        .filter(|entry| entry.trace_id == context.command_id && entry.revision == commit_revision)
        .cloned()
        .collect();
    Ok(CommandResult {
        state: next,
        events,
    })
}

/// 供房间层构造初始状态；字段与固定测试数据同形。
pub fn empty_player(player_id: String, seat: u8, display_name: String) -> Player {
    Player {
        player_id,
        seat,
        display_name,
        ready: false,
        connected: true,
        bot: false,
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
