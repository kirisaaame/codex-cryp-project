//! 领域状态到线上投影的转换。房间是唯一的投影生产者。

use sgl_domain::{GameState, Phase};
use sgl_protocol::{EnemyView, HandCard, PlayerView, PublicAction, Snapshot, TeachingEvent, Uuid};

/// 快照只携带协议闭集内的数值。领域不变量先于投影成立，这里的截断仅
/// 防止越界值被编码层整条丢弃；出现截断即代表领域缺陷，测试中会立即暴露。
fn bounded_u8(value: i32, max: i32) -> u8 {
    debug_assert!(
        (0..=max).contains(&value),
        "domain value {value} outside 0..={max}"
    );
    value.clamp(0, max) as u8
}

fn bounded_count(value: usize, max: usize) -> u8 {
    debug_assert!(value <= max, "domain count {value} outside 0..={max}");
    value.min(max) as u8
}

fn bounded_u16(value: i32, max: i32) -> u16 {
    debug_assert!(
        (0..=max).contains(&value),
        "domain value {value} outside 0..={max}"
    );
    value.clamp(0, max) as u16
}

pub(crate) fn id(text: &str) -> Uuid {
    Uuid::parse_str(text).unwrap_or_else(|_| panic!("room state holds a non-uuid id: {text}"))
}

pub(crate) fn phase(phase: Phase) -> &'static str {
    match phase {
        Phase::Waiting => "Waiting",
        Phase::PlayerPhase => "PlayerPhase",
        Phase::Victory => "Victory",
        Phase::Defeat => "Defeat",
        Phase::Aborted => "Aborted",
        Phase::Closed => "Closed",
    }
}

pub(crate) fn snapshot(state: &GameState, viewer: &str) -> Snapshot {
    let view = sgl_domain::snapshot(state, viewer);
    Snapshot {
        room_id: id(&view.room_id),
        revision: view.revision,
        lobby_generation: view.lobby_generation,
        host_player_id: id(&view.host_player_id),
        viewer_player_id: id(&view.viewer_player_id),
        scenario: view.scenario,
        experiment_run_id: view.experiment_run_id.as_deref().map(id),
        ruleset_version: sgl_domain::cards::RULESET.to_string(),
        phase: phase(view.phase).to_string(),
        battle_id: view.battle_id.as_deref().map(id),
        round: view.round,
        players: view
            .players
            .iter()
            .map(|player| PlayerView {
                player_id: id(&player.player_id),
                seat: player.seat,
                display_name: player.display_name.clone(),
                ready: player.ready,
                connected: player.connected,
                hp: bounded_u8(player.hp, 40),
                max_hp: bounded_u8(player.max_hp, 40),
                energy: bounded_u8(player.energy, 3),
                block: bounded_u16(player.block, 999),
                ended_turn: player.ended_turn,
                draw_count: bounded_count(player.draw_count, 9),
                hand_count: bounded_count(player.hand_count, 9),
                discard_count: bounded_count(player.discard_count, 9),
            })
            .collect(),
        self_hand: view
            .self_hand
            .iter()
            .map(|card| HandCard {
                card_instance_id: id(&card.card_instance_id),
                definition_id: card.definition_id.clone(),
            })
            .collect(),
        enemy: view.enemy.as_ref().map(|enemy| EnemyView {
            entity_id: id(&enemy.entity_id),
            definition_id: enemy.definition_id.clone(),
            hp: bounded_u8(enemy.hp, 60),
            max_hp: bounded_u8(enemy.max_hp, 60),
            block: bounded_u16(enemy.block, 999),
            intent_damage: bounded_u8(enemy.intent_damage, 60),
        }),
        public_log: view
            .public_log
            .iter()
            .map(|entry| PublicAction {
                event_id: id(&entry.event_id),
                trace_id: id(&entry.trace_id),
                revision: entry.revision,
                kind: entry.kind.clone(),
                actor_id: entry.actor_id.as_deref().map(id),
                target_id: entry.target_id.as_deref().map(id),
                card_definition_id: entry.card_definition_id.clone(),
                amount: entry.amount.map(|amount| bounded_u16(amount, 999)),
            })
            .collect(),
    }
}

/// 教学事件。`explanation_key` 必须等于 `{node}.{outcome}`，编解码两侧都校验。
#[allow(clippy::too_many_arguments)]
pub(crate) fn event(
    command: Option<Uuid>,
    room: Option<&str>,
    battle: Option<&str>,
    node: &str,
    outcome: &str,
    code: Option<&str>,
    sequence: u16,
) -> TeachingEvent {
    let event_id = Uuid::new_v4();
    TeachingEvent {
        event_id,
        trace_id: command.unwrap_or(event_id),
        source: "server_runtime".to_string(),
        producer: "server".to_string(),
        node: node.to_string(),
        outcome: outcome.to_string(),
        sequence,
        room_id: room.map(id),
        battle_id: battle.map(id),
        command_id: command,
        code: code.map(str::to_string),
        explanation_key: format!("{node}.{outcome}"),
        evidence_ref: Some(event_id),
    }
}
