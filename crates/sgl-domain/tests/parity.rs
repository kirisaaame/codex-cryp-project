use std::fs;
use std::path::PathBuf;

use serde::Deserialize;
use sgl_domain::{
    BattleCommand, CardRef, CommandContext, CommandResult, GameState, IdSource, Phase, Rng,
    RuleError, Snapshot, Target, TargetKind, apply_command, snapshot,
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
        format!("00000000-0000-4000-8000-{:012x}", self.0)
    }
}

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures")
}

fn read_json<T: for<'de> Deserialize<'de>>(name: &str) -> T {
    let path = fixtures_dir().join(format!("{name}.json"));
    let text = fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("读取 {} 失败: {error}", path.display()));
    serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("解析 {} 失败: {error}", path.display()))
}

#[derive(Deserialize)]
struct FixtureFile {
    state: GameState,
}

fn load_state(name: &str) -> GameState {
    read_json::<FixtureFile>(name).state
}

fn first_card(state: &GameState, player_index: usize, definition_id: &str) -> CardRef {
    state.players[player_index]
        .hand
        .iter()
        .find(|card| card.definition_id == definition_id)
        .unwrap_or_else(|| panic!("玩家缺少卡牌 {definition_id}"))
        .clone()
}

/// 与 Node 的 `arrange` 一致：把指定卡牌放到手牌首位，手牌保持 5 张。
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
    command_id: &str,
    rng: &mut dyn Rng,
    ids: &mut dyn IdSource,
) -> Result<CommandResult, RuleError> {
    let context = CommandContext {
        player_id,
        battle_id: state.battle_id.as_deref().expect("战斗未开始"),
        round: state.round.expect("缺少回合"),
        command_id,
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
    command_id: &str,
    rng: &mut dyn Rng,
    ids: &mut dyn IdSource,
) -> Result<CommandResult, RuleError> {
    let context = CommandContext {
        player_id,
        battle_id: state.battle_id.as_deref().expect("战斗未开始"),
        round: state.round.expect("缺少回合"),
        command_id,
    };
    apply_command(state, &BattleCommand::EndTurn, &context, rng, ids)
}

#[derive(Deserialize)]
struct VerdictsFile {
    cases: Vec<VerdictCase>,
}

#[derive(Deserialize)]
struct VerdictCase {
    id: String,
    fixture: String,
    expected: Expected,
}

#[derive(Deserialize)]
struct Expected {
    status: String,
    code: Option<String>,
    phase: Phase,
    round: Option<u32>,
    revision: u64,
    enemy_hp: Option<i32>,
    energy: Vec<i32>,
    hp: Vec<i32>,
    hand_counts: Vec<usize>,
}

struct CaseRun {
    result: Result<CommandResult, RuleError>,
    fallback: GameState,
}

impl CaseRun {
    fn state(&self) -> &GameState {
        self.result
            .as_ref()
            .map(|result| &result.state)
            .unwrap_or(&self.fallback)
    }
}

fn run_case(case: &VerdictCase) -> CaseRun {
    let mut rng = TestRng(0x5eed_2026_0101);
    let mut ids = TestIds(0);
    let fixture = load_state(&case.fixture);
    let a = fixture.players[0].player_id.clone();
    let b = fixture.players[1].player_id.clone();
    let enemy = fixture
        .enemy
        .as_ref()
        .expect("固定数据缺少敌人")
        .entity_id
        .clone();

    match case.id.as_str() {
        "V-01" => {
            let card = first_card(&fixture, 0, "spark_strike");
            let result = play(
                &fixture,
                &a,
                &card,
                TargetKind::Enemy,
                &enemy,
                "v01",
                &mut rng,
                &mut ids,
            );
            CaseRun {
                result,
                fallback: fixture,
            }
        }
        "V-04" => {
            let mut state = fixture;
            state.players[0].energy = 0;
            let card = first_card(&state, 0, "spark_strike");
            let result = play(
                &state,
                &a,
                &card,
                TargetKind::Enemy,
                &enemy,
                "v04",
                &mut rng,
                &mut ids,
            );
            CaseRun {
                result,
                fallback: state,
            }
        }
        "V-05" => {
            let card = first_card(&fixture, 0, "iron_guard");
            let result = play(
                &fixture,
                &a,
                &card,
                TargetKind::Enemy,
                &enemy,
                "v05",
                &mut rng,
                &mut ids,
            );
            CaseRun {
                result,
                fallback: fixture,
            }
        }
        "V-06" => {
            let first = end_turn(&fixture, &a, "v06a", &mut rng, &mut ids).expect("结束回合应成功");
            let card = first_card(&first.state, 0, "spark_strike");
            let result = play(
                &first.state,
                &a,
                &card,
                TargetKind::Enemy,
                &enemy,
                "v06b",
                &mut rng,
                &mut ids,
            );
            CaseRun {
                result,
                fallback: first.state,
            }
        }
        "V-07" => {
            let card = first_card(&fixture, 0, "spark_strike");
            let first = play(
                &fixture,
                &a,
                &card,
                TargetKind::Enemy,
                &enemy,
                "v07a",
                &mut rng,
                &mut ids,
            )
            .expect("胜利回合应成功");
            let second_card = first.state.players[1].hand[0].clone();
            let result = play(
                &first.state,
                &b,
                &second_card,
                TargetKind::Enemy,
                &enemy,
                "v07b",
                &mut rng,
                &mut ids,
            );
            CaseRun {
                result,
                fallback: first.state,
            }
        }
        "V-08" => {
            let first = end_turn(&fixture, &a, "v08a", &mut rng, &mut ids).expect("结束回合应成功");
            let result = end_turn(&first.state, &b, "v08b", &mut rng, &mut ids);
            CaseRun {
                result,
                fallback: first.state,
            }
        }
        "V-09" => {
            let mut state = fixture;
            let dead = state
                .players
                .iter_mut()
                .find(|player| player.player_id == b)
                .expect("缺少玩家 B");
            dead.hp = 0;
            dead.energy = 0;
            dead.ended_turn = true;
            let card = arrange(&mut state, 0, "field_mend");
            let result = play(
                &state,
                &a,
                &card,
                TargetKind::Player,
                &b,
                "v09",
                &mut rng,
                &mut ids,
            );
            CaseRun {
                result,
                fallback: state,
            }
        }
        "V-10" => {
            let first = end_turn(&fixture, &a, "v10a", &mut rng, &mut ids).expect("结束回合应成功");
            let result = end_turn(&first.state, &b, "v10b", &mut rng, &mut ids);
            CaseRun {
                result,
                fallback: first.state,
            }
        }
        other => panic!("未实现的裁决用例 {other}"),
    }
}

fn assert_case(case: &VerdictCase) {
    let run = run_case(case);
    let state = run.state();
    let expected = &case.expected;

    let status = if run.result.is_ok() {
        "applied"
    } else {
        "rejected"
    };
    assert_eq!(status, expected.status, "{} status", case.id);
    let code = run.result.as_ref().err().map(|error| error.code().as_str());
    assert_eq!(code, expected.code.as_deref(), "{} code", case.id);
    assert_eq!(state.phase, expected.phase, "{} phase", case.id);
    assert_eq!(state.round, expected.round, "{} round", case.id);
    assert_eq!(state.revision, expected.revision, "{} revision", case.id);
    assert_eq!(
        state.enemy.as_ref().map(|enemy| enemy.hp),
        expected.enemy_hp,
        "{} enemy_hp",
        case.id
    );
    assert_eq!(
        state
            .players
            .iter()
            .map(|player| player.energy)
            .collect::<Vec<_>>(),
        expected.energy,
        "{} energy",
        case.id
    );
    assert_eq!(
        state
            .players
            .iter()
            .map(|player| player.hp)
            .collect::<Vec<_>>(),
        expected.hp,
        "{} hp",
        case.id
    );
    assert_eq!(
        state
            .players
            .iter()
            .map(|player| player.hand.len())
            .collect::<Vec<_>>(),
        expected.hand_counts,
        "{} hand_counts",
        case.id
    );
}

#[test]
fn verdicts_match_node_fixtures() {
    let file: VerdictsFile = read_json("verdicts");
    // V-02/V-03 验证房间层去重和同 ID 冲突，S4 领域层不重复实现，留给 S5。
    let supported = [
        "V-01", "V-04", "V-05", "V-06", "V-07", "V-08", "V-09", "V-10",
    ];
    let mut checked = 0;
    for case in &file.cases {
        if supported.contains(&case.id.as_str()) {
            assert_case(case);
            checked += 1;
        } else {
            assert!(
                matches!(case.id.as_str(), "V-02" | "V-03"),
                "出现未知裁决用例 {}",
                case.id
            );
        }
    }
    assert_eq!(checked, supported.len());
}

#[derive(Deserialize)]
struct SnapshotsFile {
    viewer_a: Snapshot,
    viewer_b: Snapshot,
}

#[test]
fn snapshots_match_node_fixtures() {
    let state = load_state("F-NORMAL");
    let file: SnapshotsFile = read_json("snapshots");
    let viewer_a = state.players[0].player_id.clone();
    let viewer_b = state.players[1].player_id.clone();
    assert_eq!(snapshot(&state, &viewer_a), file.viewer_a);
    assert_eq!(snapshot(&state, &viewer_b), file.viewer_b);
}

#[derive(Deserialize)]
struct EventsFile {
    public_log: Vec<EventView>,
    revision_after: u64,
    enemy_hp_after: i32,
}

#[derive(Deserialize)]
struct EventView {
    revision: u64,
    kind: String,
    actor_kind: Option<String>,
    target_kind: Option<String>,
    card_definition_id: Option<String>,
    amount: Option<i32>,
}

fn actor_kind(state: &GameState, entity_id: &str) -> Option<&'static str> {
    if state
        .enemy
        .as_ref()
        .is_some_and(|enemy| enemy.entity_id == entity_id)
    {
        Some("enemy")
    } else if state
        .players
        .iter()
        .any(|player| player.player_id == entity_id)
    {
        Some("player")
    } else {
        None
    }
}

#[test]
fn public_log_matches_events_fixture() {
    let state = load_state("F-NORMAL");
    let file: EventsFile = read_json("events");
    let mut rng = TestRng(0x5eed_2026_0102);
    let mut ids = TestIds(1_000);
    let card = first_card(&state, 0, "spark_strike");
    let player = state.players[0].player_id.clone();
    let enemy = state.enemy.as_ref().unwrap().entity_id.clone();
    let result = play(
        &state,
        &player,
        &card,
        TargetKind::Enemy,
        &enemy,
        "events",
        &mut rng,
        &mut ids,
    )
    .expect("出牌应成功");

    assert_eq!(result.state.revision, file.revision_after);
    assert_eq!(result.state.enemy.as_ref().unwrap().hp, file.enemy_hp_after);
    let actual: Vec<_> = result
        .state
        .log
        .iter()
        .map(|entry| EventView {
            revision: entry.revision,
            kind: entry.kind.clone(),
            actor_kind: entry
                .actor_id
                .as_deref()
                .and_then(|id| actor_kind(&result.state, id))
                .map(str::to_string),
            target_kind: entry
                .target_id
                .as_deref()
                .and_then(|id| actor_kind(&result.state, id))
                .map(str::to_string),
            card_definition_id: entry.card_definition_id.clone(),
            amount: entry.amount,
        })
        .collect();
    assert_eq!(actual.len(), file.public_log.len());
    for (index, (actual, expected)) in actual.iter().zip(&file.public_log).enumerate() {
        assert_eq!(
            actual.revision, expected.revision,
            "第 {index} 条日志 revision"
        );
        assert_eq!(actual.kind, expected.kind, "第 {index} 条日志 kind");
        assert_eq!(
            actual.actor_kind, expected.actor_kind,
            "第 {index} 条日志 actor"
        );
        assert_eq!(
            actual.target_kind, expected.target_kind,
            "第 {index} 条日志 target"
        );
        assert_eq!(
            actual.card_definition_id, expected.card_definition_id,
            "第 {index} 条日志 card"
        );
        assert_eq!(actual.amount, expected.amount, "第 {index} 条日志 amount");
    }
}
