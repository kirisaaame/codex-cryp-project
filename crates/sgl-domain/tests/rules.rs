use std::fs;
use std::path::PathBuf;

use serde::Deserialize;
use sgl_domain::{
    ActorContext, BattleCommand, CardRef, CommandContext, GameState, IdSource, MAX_ROUND, Phase,
    Rng, RuleError, Target, TargetKind, apply_command, restart_battle, start_battle,
};

struct TestRng(u64);

impl Rng for TestRng {
    fn below(&mut self, upper: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 as usize) % upper
    }
}

struct TestIds(u64);

impl IdSource for TestIds {
    fn next_id(&mut self) -> String {
        self.0 += 1;
        format!("10000000-0000-4000-8000-{:012x}", self.0)
    }
}

#[derive(Deserialize)]
struct FixtureFile {
    state: GameState,
}

fn load_state(name: &str) -> GameState {
    let path: PathBuf = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures")
        .join(format!("{name}.json"));
    let text = fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("读取 {} 失败: {error}", path.display()));
    serde_json::from_str::<FixtureFile>(&text)
        .unwrap_or_else(|error| panic!("解析 {} 失败: {error}", path.display()))
        .state
}

fn arrange(state: &mut GameState, player_index: usize, definition_id: &str) -> CardRef {
    let player = &mut state.players[player_index];
    let mut all = std::mem::take(&mut player.hand);
    all.extend(std::mem::take(&mut player.draw));
    all.extend(std::mem::take(&mut player.discard));
    let index = all
        .iter()
        .position(|card| card.definition_id == definition_id)
        .unwrap_or_else(|| panic!("玩家牌堆缺少卡牌 {definition_id}"));
    let card = all.remove(index);
    let mut hand = vec![card.clone()];
    hand.extend(all.iter().take(4).cloned());
    player.hand = hand;
    player.draw = all.into_iter().skip(4).collect();
    player.discard.clear();
    card
}

fn play(
    state: &GameState,
    player_id: &str,
    card: &CardRef,
    kind: TargetKind,
    target_id: &str,
    rng: &mut dyn Rng,
    ids: &mut dyn IdSource,
) -> Result<sgl_domain::CommandResult, RuleError> {
    let context = CommandContext {
        player_id,
        battle_id: state.battle_id.as_deref().expect("战斗未开始"),
        round: state.round.expect("缺少回合"),
        command_id: "test-play",
    };
    apply_command(
        state,
        &BattleCommand::PlayCard {
            card_instance_id: card.card_instance_id.clone(),
            target: Target {
                kind,
                entity_id: target_id.to_string(),
            },
        },
        &context,
        rng,
        ids,
    )
}

fn end_turn(
    state: &GameState,
    player_id: &str,
    rng: &mut dyn Rng,
    ids: &mut dyn IdSource,
) -> Result<sgl_domain::CommandResult, RuleError> {
    let context = CommandContext {
        player_id,
        battle_id: state.battle_id.as_deref().expect("战斗未开始"),
        round: state.round.expect("缺少回合"),
        command_id: "test-end",
    };
    apply_command(state, &BattleCommand::EndTurn, &context, rng, ids)
}

fn fresh() -> (GameState, String, String, String, TestRng, TestIds) {
    let state = load_state("F-NORMAL");
    let a = state.players[0].player_id.clone();
    let b = state.players[1].player_id.clone();
    let enemy = state.enemy.as_ref().expect("缺少敌人").entity_id.clone();
    (state, a, b, enemy, TestRng(0x0dd_2026), TestIds(0))
}

#[test]
fn four_cards_apply_expected_effects() {
    let (mut state, a, b, enemy, mut rng, mut ids) = fresh();

    let spark = arrange(&mut state, 0, "spark_strike");
    let result = play(
        &state,
        &a,
        &spark,
        TargetKind::Enemy,
        &enemy,
        &mut rng,
        &mut ids,
    )
    .expect("火花突击应成功");
    assert_eq!(result.state.enemy.as_ref().unwrap().hp, 54);
    assert_eq!(result.state.players[0].energy, 2);
    assert_eq!(result.state.players[0].hand.len(), 4);
    assert_eq!(result.state.players[0].discard.len(), 1);

    let iron = arrange(&mut state, 0, "iron_guard");
    let result = play(
        &state,
        &a,
        &iron,
        TargetKind::SelfPlayer,
        &a,
        &mut rng,
        &mut ids,
    )
    .expect("铁壁应成功");
    assert_eq!(result.state.players[0].block, 5);
    assert_eq!(result.state.players[0].energy, 2);

    let mut mend_state = state.clone();
    mend_state.players[0].hp = 30;
    mend_state.players[1].hp = 30;
    let mend = arrange(&mut mend_state, 0, "field_mend");
    let result = play(
        &mend_state,
        &a,
        &mend,
        TargetKind::Player,
        &b,
        &mut rng,
        &mut ids,
    )
    .expect("战地修复应成功");
    assert_eq!(result.state.players[1].hp, 34);
    assert_eq!(result.state.players[0].energy, 2);

    let heavy = arrange(&mut state, 0, "heavy_pulse");
    let result = play(
        &state,
        &a,
        &heavy,
        TargetKind::Enemy,
        &enemy,
        &mut rng,
        &mut ids,
    )
    .expect("重脉冲应成功");
    assert_eq!(result.state.enemy.as_ref().unwrap().hp, 49);
    assert_eq!(result.state.players[0].energy, 1);
}

#[test]
fn invalid_actions_keep_state_unchanged() {
    let (mut state, a, b, enemy, mut rng, mut ids) = fresh();

    let iron = arrange(&mut state, 0, "iron_guard");
    let spark = arrange(&mut state, 0, "spark_strike");
    let before = state.clone();
    let error = play(
        &state,
        &a,
        &iron,
        TargetKind::Enemy,
        &enemy,
        &mut rng,
        &mut ids,
    )
    .unwrap_err();
    assert_eq!(error.code().as_str(), "INVALID_TARGET");
    assert_eq!(state, before);

    let error = play(
        &state,
        &a,
        &spark,
        TargetKind::SelfPlayer,
        &a,
        &mut rng,
        &mut ids,
    )
    .unwrap_err();
    assert_eq!(error.code().as_str(), "INVALID_TARGET");
    assert_eq!(state, before);

    let mut dead_state = state.clone();
    dead_state.players[1].hp = 0;
    dead_state.players[1].energy = 0;
    dead_state.players[1].ended_turn = true;
    let mend = arrange(&mut dead_state, 0, "field_mend");
    let error = play(
        &dead_state,
        &a,
        &mend,
        TargetKind::Player,
        &b,
        &mut rng,
        &mut ids,
    )
    .unwrap_err();
    assert_eq!(error.code().as_str(), "INVALID_TARGET");
    assert_eq!(dead_state.players[1].hp, 0);

    let mut poor = state.clone();
    poor.players[0].energy = 0;
    let error = play(
        &poor,
        &a,
        &spark,
        TargetKind::Enemy,
        &enemy,
        &mut rng,
        &mut ids,
    )
    .unwrap_err();
    assert_eq!(error.code().as_str(), "INSUFFICIENT_ENERGY");
    assert_eq!(poor.players[0].energy, 0);
    assert_eq!(poor.players[0].hand.len(), 5);

    let mut dead_actor = state.clone();
    dead_actor.players[0].hp = 0;
    let error = play(
        &dead_actor,
        &a,
        &spark,
        TargetKind::Enemy,
        &enemy,
        &mut rng,
        &mut ids,
    )
    .unwrap_err();
    assert_eq!(error.code().as_str(), "PLAYER_DEAD");
}

#[test]
fn start_battle_resets_and_conserves_deck() {
    let (mut state, a, _b, _enemy, mut rng, mut ids) = fresh();
    state.phase = Phase::Waiting;
    state.battle_id = None;
    state.round = None;
    state.enemy = None;
    state.log.clear();
    state.host_player_id = a.clone();
    for player in &mut state.players {
        player.ready = true;
    }
    let before_revision = state.revision;

    let result = start_battle(
        &state,
        &ActorContext {
            player_id: &a,
            command_id: "start",
        },
        &mut rng,
        &mut ids,
    )
    .expect("战斗应能开始");
    assert_eq!(result.state.phase, Phase::PlayerPhase);
    assert_eq!(result.state.round, Some(1));
    assert_eq!(result.state.enemy.as_ref().unwrap().hp, 60);
    assert_eq!(result.state.revision, before_revision + 1);
    assert_eq!(result.state.log.len(), 1);
    assert_eq!(result.state.log[0].kind, "round_started");
    for player in &result.state.players {
        assert_eq!(player.hp, 40);
        assert_eq!(player.energy, 3);
        assert_eq!(player.hand.len(), 5);
        assert_eq!(
            player.hand.len() + player.draw.len() + player.discard.len(),
            9
        );
    }

    let error = start_battle(
        &result.state,
        &ActorContext {
            player_id: &a,
            command_id: "start-again",
        },
        &mut rng,
        &mut ids,
    )
    .unwrap_err();
    assert_eq!(error.code().as_str(), "INVALID_PHASE");
}

#[test]
fn restart_returns_lobby_to_waiting() {
    let (mut state, a, _b, enemy, mut rng, mut ids) = fresh();
    state.enemy.as_mut().unwrap().hp = 6;
    let spark = arrange(&mut state, 0, "spark_strike");
    let won = play(
        &state,
        &a,
        &spark,
        TargetKind::Enemy,
        &enemy,
        &mut rng,
        &mut ids,
    )
    .expect("一击应胜利")
    .state;
    assert_eq!(won.phase, Phase::Victory);
    let generation = won.lobby_generation;

    let result = restart_battle(
        &won,
        &ActorContext {
            player_id: &a,
            command_id: "restart",
        },
    )
    .expect("胜利后应能重开");
    assert_eq!(result.state.phase, Phase::Waiting);
    assert_eq!(result.state.battle_id, None);
    assert_eq!(result.state.round, None);
    assert_eq!(result.state.enemy, None);
    assert_eq!(result.state.lobby_generation, generation + 1);
    assert!(result.state.log.is_empty());
    for player in &result.state.players {
        assert_eq!(player.hp, 0);
        assert_eq!(player.hand.len(), 0);
        assert_eq!(player.ready, player.bot);
    }

    let error = restart_battle(
        &result.state,
        &ActorContext {
            player_id: &a,
            command_id: "restart-again",
        },
    )
    .unwrap_err();
    assert_eq!(error.code().as_str(), "INVALID_PHASE");

    let error = restart_battle(
        &won,
        &ActorContext {
            player_id: "someone-else",
            command_id: "restart-not-host",
        },
    )
    .unwrap_err();
    assert_eq!(error.code().as_str(), "NOT_HOST");
}

#[test]
fn events_cover_only_the_current_commit() {
    let (state, a, b, _enemy, mut rng, mut ids) = fresh();
    // 两人复用同一 command_id 依次结束回合；第二次返回的 events 必须只属于本次提交。
    let first = end_turn(&state, &a, &mut rng, &mut ids).expect("甲结束回合应成功");
    assert_eq!(first.state.revision, state.revision + 1);
    assert_eq!(first.events.len(), 1);
    assert_eq!(first.events[0].kind, "end_turn");
    assert_eq!(first.events[0].actor_id.as_deref(), Some(a.as_str()));

    let second = end_turn(&first.state, &b, &mut rng, &mut ids).expect("乙结束回合应成功");
    assert_eq!(second.state.revision, first.state.revision + 1);
    let leaked: Vec<(u64, &str)> = second
        .events
        .iter()
        .map(|entry| (entry.revision, entry.kind.as_str()))
        .collect();
    assert!(
        second
            .events
            .iter()
            .all(|entry| entry.revision == second.state.revision),
        "第二次提交返回了上一提交的事件: {leaked:?}"
    );
    assert_eq!(second.events.len(), 4);
    assert_eq!(second.events.last().unwrap().kind, "round_started");
    assert!(
        second
            .events
            .iter()
            .any(|entry| entry.kind == "enemy_action")
    );

    // 公开历史仍然保留双方的动作。
    assert!(second.state.log.iter().any(|entry| {
        entry.revision == first.state.revision
            && entry.kind == "end_turn"
            && entry.actor_id.as_deref() == Some(a.as_str())
    }));
    assert!(second.state.log.iter().any(|entry| {
        entry.revision == second.state.revision
            && entry.kind == "end_turn"
            && entry.actor_id.as_deref() == Some(b.as_str())
    }));
}

#[test]
fn round_limit_stops_at_one_million() {
    let (mut state, a, b, _enemy, mut rng, mut ids) = fresh();
    state.round = Some(MAX_ROUND);
    let first = end_turn(&state, &a, &mut rng, &mut ids).expect("结束回合应成功");
    let result = end_turn(&first.state, &b, &mut rng, &mut ids).expect("结束回合应成功");
    assert_eq!(result.state.phase, Phase::Aborted);
    assert_eq!(result.state.round, Some(MAX_ROUND));
    assert_eq!(result.state.log.last().unwrap().kind, "aborted");

    let (mut state, a, b, _enemy, mut rng, mut ids) = fresh();
    state.round = Some(MAX_ROUND - 1);
    let first = end_turn(&state, &a, &mut rng, &mut ids).expect("结束回合应成功");
    let result = end_turn(&first.state, &b, &mut rng, &mut ids).expect("结束回合应成功");
    assert_eq!(result.state.phase, Phase::PlayerPhase);
    assert_eq!(result.state.round, Some(MAX_ROUND));
    for player in &result.state.players {
        assert_eq!(player.hand.len(), 5);
        assert_eq!(player.energy, 3);
    }
}
