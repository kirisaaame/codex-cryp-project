//! 房间服务的行为测试。每个 `Sink` 都按服务端契约校验消息，
//! 因此任何越界投影或事件次序错误都会在这里失败。

use crate::chat::{ChatOutbound, ChatSend};
use crate::config::RoomConfig;
use crate::service::{RoomService, ShutdownCounts, Sink};
use serde_json::Value;
use sgl_domain::GameState;
use sgl_protocol::{
    self as protocol, Action, Body, Command, Control, Reply, Target, Uuid, WebBody,
};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

struct Mock {
    #[cfg(feature = "s9-timing")]
    delay_push: AtomicBool,
    id: Uuid,
    out: UnboundedSender<(Option<Uuid>, Value)>,
    refuse: AtomicBool,
    seq: AtomicU64,
    /// 协作流写出记录；与游戏消息分开，便于逐帧核对。
    chat: Mutex<Vec<ChatOutbound>>,
    /// 模拟写不出去的对端：帧留在房间层队列里，发送端只看到 `queued`。
    chat_down: AtomicBool,
    /// 模拟已经封口的第二条流：写出一律 `Closed`，帧不得重投、也不得递归收尾。
    chat_sealed: AtomicBool,
}

impl Mock {
    fn record(&self, command_id: Option<Uuid>, reply: Reply) -> bool {
        let text = protocol::encode(&reply).expect("服务端消息必须满足协议");
        let value: Value = serde_json::from_str(&text).expect("服务端投影必须是 JSON");
        self.out.send((command_id, value)).expect("测试通道仍可写");
        true
    }

    /// 取走已写出的协作流帧。
    fn take_chat(&self) -> Vec<ChatOutbound> {
        std::mem::take(&mut *self.chat.lock().expect("协作流记录可锁"))
    }
}

impl Sink for Mock {
    fn connection_id(&self) -> Uuid {
        self.id
    }

    fn send(&self, command_id: Option<Uuid>, body: Body) -> bool {
        #[cfg(feature = "s9-timing")]
        if command_id.is_none() && self.delay_push.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(12));
        }
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        self.record(
            command_id,
            Reply {
                protocol_version: 1,
                server_instance_id: Uuid::new_v4(),
                message_seq: seq,
                command_id,
                body,
            },
        )
    }

    fn send_and_finish(&self, command_id: Option<Uuid>, body: Body) -> bool {
        self.send(command_id, body)
    }

    fn mark_joined(&self) -> bool {
        !self.refuse.load(Ordering::Relaxed)
    }

    fn send_web(&self, command_id: Uuid, body: WebBody) -> bool {
        let text = protocol::encode_web(command_id, &body).expect("Web 消息必须满足协议");
        let value: Value = serde_json::from_str(&text).expect("Web 投影必须是 JSON");
        self.out
            .send((Some(command_id), value))
            .expect("测试通道仍可写");
        true
    }

    fn send_chat(&self, frame: ChatOutbound) -> ChatSend {
        if self.chat_sealed.load(Ordering::Relaxed) {
            return ChatSend::Closed;
        }
        if self.chat_down.load(Ordering::Relaxed) {
            return ChatSend::Full;
        }
        self.chat.lock().expect("协作流记录可锁").push(frame);
        ChatSend::Queued
    }
}

type MockReceiver = UnboundedReceiver<(Option<Uuid>, Value)>;

mod chat;

fn mock() -> (Arc<Mock>, MockReceiver) {
    let (out, rx) = unbounded_channel();
    (
        Arc::new(Mock {
            #[cfg(feature = "s9-timing")]
            delay_push: AtomicBool::new(false),
            id: Uuid::new_v4(),
            out,
            refuse: AtomicBool::new(false),
            seq: AtomicU64::new(0),
            chat: Mutex::new(Vec::new()),
            chat_down: AtomicBool::new(false),
            chat_sealed: AtomicBool::new(false),
        }),
        rx,
    )
}

fn cmd(
    id: Uuid,
    room: Option<Uuid>,
    battle: Option<Uuid>,
    round: Option<u32>,
    action: Action,
) -> Command {
    Command {
        protocol_version: 1,
        command_id: id,
        server_instance_id: None,
        room_id: room,
        battle_id: battle,
        round,
        action,
    }
}

fn join_action(room: Option<Uuid>, name: &str) -> Action {
    join_run(room, name, None)
}

fn join_run(room: Option<Uuid>, name: &str, run: Option<Uuid>) -> Action {
    Action::JoinRoom {
        mode: if room.is_some() { "join" } else { "create" }.to_string(),
        target_room_id: room,
        display_name: name.to_string(),
        experiment_run_id: run,
    }
}

async fn next(rx: &mut MockReceiver) -> Value {
    let (_, value) = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("消息应在 2 秒内到达")
        .expect("测试通道未关闭");
    value
}

async fn until(rx: &mut MockReceiver, matches: impl Fn(&Value) -> bool) -> Value {
    loop {
        let value = next(rx).await;
        if matches(&value) {
            return value;
        }
    }
}

fn payload(value: &Value) -> &Value {
    &value["payload"]
}

fn status(value: &Value) -> &str {
    payload(value)["status"].as_str().unwrap_or_default()
}

fn code(value: &Value) -> &str {
    payload(value)["code"].as_str().unwrap_or_default()
}

async fn reply(rx: &mut MockReceiver, id: Uuid) -> Value {
    until(rx, |value| value["command_id"] == id.to_string()).await
}

async fn push(rx: &mut MockReceiver, reason: &str) -> Value {
    until(rx, |value| {
        value["type"] == "StateUpdate" && payload(value)["reason"] == reason
    })
    .await
}

async fn join(
    service: &RoomService,
    sink: &Arc<Mock>,
    rx: &mut MockReceiver,
    id: Uuid,
    target: Option<Uuid>,
    name: &str,
) -> Value {
    service.test_submit(sink, cmd(id, None, None, None, join_action(target, name)));
    reply(rx, id).await
}

fn room_of(value: &Value) -> Uuid {
    Uuid::parse_str(
        payload(value)["snapshot"]["room_id"]
            .as_str()
            .expect("快照房号"),
    )
    .expect("快照房号是 UUID")
}

fn seat(value: &Value) -> u8 {
    let snapshot = &payload(value)["snapshot"];
    let viewer = &snapshot["viewer_player_id"];
    let players = snapshot["players"].as_array().expect("名册");
    players
        .iter()
        .find(|player| &player["player_id"] == viewer)
        .expect("本人在名册")["seat"]
        .as_u64()
        .expect("座位") as u8
}

fn fixture_doc(name: &str) -> Value {
    let path = format!(
        "{}/../../tests/fixtures/{name}.json",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_str(&std::fs::read_to_string(path).expect("固定数据可读")).expect("固定数据")
}

fn fixture_named(name: &str) -> GameState {
    serde_json::from_value(fixture_doc(name)["state"].clone()).expect("固定状态")
}

fn fixture() -> GameState {
    fixture_named("F-NORMAL")
}

/// 三份摘要共用的投影字段：版本、回合、敌人生命、本人能量与手牌张数。
fn summary(snapshot: &Value) -> Value {
    serde_json::json!({
        "revision": snapshot["revision"],
        "round": snapshot["round"],
        "enemy_hp": snapshot["enemy"]["hp"],
        "energy": snapshot["players"][0]["energy"],
        "hand": snapshot["players"][0]["hand_count"],
    })
}

/// 去掉观察者相关字段后的公开投影，用于两端逐字段对照。
fn public(snapshot: &Value) -> Value {
    let mut shared = snapshot.clone();
    if let Some(map) = shared.as_object_mut() {
        map.remove("viewer_player_id");
        map.remove("self_hand");
    }
    shared
}

fn viewer(snapshot: &Value) -> String {
    snapshot["viewer_player_id"]
        .as_str()
        .expect("观察者号")
        .to_string()
}

fn hand_ids(snapshot: &Value) -> Vec<String> {
    snapshot["self_hand"]
        .as_array()
        .expect("本人手牌")
        .iter()
        .map(|card| {
            card["card_instance_id"]
                .as_str()
                .expect("卡牌实例号")
                .to_string()
        })
        .collect()
}

fn fixture_hand(document: &Value, seat: usize) -> Vec<String> {
    document["state"]["players"][seat]["hand"]
        .as_array()
        .expect("固定手牌")
        .iter()
        .map(|card| {
            card["card_instance_id"]
                .as_str()
                .expect("卡牌实例号")
                .to_string()
        })
        .collect()
}

fn fixture_room() -> Uuid {
    Uuid::parse_str(&fixture().room_id).expect("固定房号")
}

fn fixed_config() -> RoomConfig {
    RoomConfig {
        abort_grace: Duration::from_millis(20),
        bot_delay: Duration::from_millis(5),
        ..RoomConfig::default()
    }
    .fixed(fixture())
}

async fn ready(
    service: &RoomService,
    sink: &Arc<Mock>,
    rx: &mut MockReceiver,
    room: Uuid,
    value: bool,
) -> Value {
    let id = Uuid::new_v4();
    service.test_submit(
        sink,
        cmd(
            id,
            Some(room),
            None,
            None,
            Action::SetReady {
                ready: value,
                lobby_generation: 1,
            },
        ),
    );
    reply(rx, id).await
}

async fn start(
    service: &RoomService,
    sink: &Arc<Mock>,
    rx: &mut MockReceiver,
    room: Uuid,
) -> Value {
    let id = Uuid::new_v4();
    service.test_submit(
        sink,
        cmd(
            id,
            Some(room),
            None,
            None,
            Action::StartBattle {
                lobby_generation: 1,
            },
        ),
    );
    reply(rx, id).await
}

async fn sync(service: &RoomService, sink: &Arc<Mock>, rx: &mut MockReceiver, room: Uuid) -> Value {
    let id = Uuid::new_v4();
    service.test_submit(sink, cmd(id, Some(room), None, None, Action::SyncState {}));
    reply(rx, id).await
}

#[tokio::test]
async fn lobby_join_ready_start_and_full() {
    let service = RoomService::spawn(RoomConfig::default());
    let (host, mut host_rx) = mock();
    let (guest, mut guest_rx) = mock();
    let (third, mut third_rx) = mock();

    let created = join(&service, &host, &mut host_rx, Uuid::new_v4(), None, "甲").await;
    assert_eq!(status(&created), "applied");
    let room = room_of(&created);
    assert_eq!(seat(&created), 1);

    let joined = join(
        &service,
        &guest,
        &mut guest_rx,
        Uuid::new_v4(),
        Some(room),
        "乙",
    )
    .await;
    assert_eq!(status(&joined), "applied");
    assert_eq!(seat(&joined), 2);
    assert_eq!(
        payload(&joined)["snapshot"]["players"][1]["display_name"],
        "乙"
    );
    push(&mut host_rx, "joined").await;

    let full = join(
        &service,
        &third,
        &mut third_rx,
        Uuid::new_v4(),
        Some(room),
        "丙",
    )
    .await;
    assert_eq!(status(&full), "rejected");
    assert_eq!(code(&full), "ROOM_FULL");

    let not_ready = start(&service, &host, &mut host_rx, room).await;
    assert_eq!(status(&not_ready), "rejected");
    assert_eq!(code(&not_ready), "NOT_READY");

    assert_eq!(
        status(&ready(&service, &guest, &mut guest_rx, room, true).await),
        "applied"
    );
    assert_eq!(
        status(&ready(&service, &host, &mut host_rx, room, true).await),
        "applied"
    );

    let not_host = start(&service, &guest, &mut guest_rx, room).await;
    assert_eq!(status(&not_host), "rejected");
    assert_eq!(code(&not_host), "NOT_HOST");

    let started = start(&service, &host, &mut host_rx, room).await;
    assert_eq!(status(&started), "applied");
    assert_eq!(payload(&started)["snapshot"]["phase"], "PlayerPhase");
    assert!(!payload(&started)["snapshot"]["battle_id"].is_null());
    push(&mut guest_rx, "battle_started").await;

    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 1);
    assert_eq!(metrics.bindings, 2);
    assert_eq!(metrics.ai_tasks, 0);
}

#[tokio::test]
async fn started_room_rejects_new_join() {
    let service = RoomService::spawn(RoomConfig::default());
    let (host, mut host_rx) = mock();
    let (guest, mut guest_rx) = mock();
    let (late, mut late_rx) = mock();

    let created = join(&service, &host, &mut host_rx, Uuid::new_v4(), None, "甲").await;
    assert_eq!(status(&created), "applied");
    let room = room_of(&created);
    let joined = join(
        &service,
        &guest,
        &mut guest_rx,
        Uuid::new_v4(),
        Some(room),
        "乙",
    )
    .await;
    assert_eq!(status(&joined), "applied");
    push(&mut host_rx, "joined").await;

    assert_eq!(
        status(&ready(&service, &guest, &mut guest_rx, room, true).await),
        "applied"
    );
    assert_eq!(
        status(&ready(&service, &host, &mut host_rx, room, true).await),
        "applied"
    );
    assert_eq!(
        status(&start(&service, &host, &mut host_rx, room).await),
        "applied"
    );
    push(&mut guest_rx, "battle_started").await;

    let late_id = Uuid::new_v4();
    service.test_submit(
        &late,
        cmd(late_id, None, None, None, join_action(Some(room), "丙")),
    );
    let refused = reply(&mut late_rx, late_id).await;
    assert_eq!(status(&refused), "rejected");
    // 两席房开战后必然满员，满员判定先于阶段判定拦下请求；
    // 无论拒绝码落在满员还是阶段不符，都不占席、不回快照。
    assert!(matches!(code(&refused), "ROOM_FULL" | "INVALID_PHASE"));
    assert!(payload(&refused)["player_id"].is_null());
    assert!(payload(&refused)["snapshot"].is_null());

    let probe_id = Uuid::new_v4();
    service.test_submit(&late, cmd(probe_id, None, None, None, Action::SyncState {}));
    let probe = reply(&mut late_rx, probe_id).await;
    assert_eq!(probe["type"], "ProtocolError");
    assert_eq!(code(&probe), "NOT_JOINED");

    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 1);
    assert_eq!(metrics.bindings, 2);
}

#[tokio::test]
async fn last_seat_goes_to_one_of_two_concurrent_joins() {
    let service = RoomService::spawn(RoomConfig::default());
    let (host, mut host_rx) = mock();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();

    let created = join(&service, &host, &mut host_rx, Uuid::new_v4(), None, "甲").await;
    assert_eq!(status(&created), "applied");
    let room = room_of(&created);

    // 两个申请在同一轮送出，房间层按 actor 顺序裁决，只有一人拿到第二席。
    let alpha_id = Uuid::new_v4();
    let beta_id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(alpha_id, None, None, None, join_action(Some(room), "乙")),
    );
    service.test_submit(
        &beta,
        cmd(beta_id, None, None, None, join_action(Some(room), "丙")),
    );

    let alpha_reply = reply(&mut alpha_rx, alpha_id).await;
    let beta_reply = reply(&mut beta_rx, beta_id).await;
    let applied = [&alpha_reply, &beta_reply]
        .iter()
        .filter(|value| status(value) == "applied")
        .count();
    let full = [&alpha_reply, &beta_reply]
        .iter()
        .filter(|value| status(value) == "rejected" && code(value) == "ROOM_FULL")
        .count();
    assert_eq!(applied, 1);
    assert_eq!(full, 1);

    if status(&alpha_reply) == "applied" {
        assert_eq!(seat(&alpha_reply), 2);
    } else {
        assert_eq!(seat(&beta_reply), 2);
    }

    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 1);
    assert_eq!(metrics.bindings, 2);
}

#[tokio::test]
async fn join_dedup_and_conflict() {
    let service = RoomService::spawn(RoomConfig::default());
    let (host, mut host_rx) = mock();
    let (guest, mut guest_rx) = mock();
    let room = room_of(&join(&service, &host, &mut host_rx, Uuid::new_v4(), None, "甲").await);
    let id = Uuid::new_v4();
    let first = join(&service, &guest, &mut guest_rx, id, Some(room), "乙").await;
    assert_eq!(status(&first), "applied");
    assert_eq!(seat(&first), 2);
    push(&mut host_rx, "joined").await;

    let resend = |name: &str| {
        service.test_submit(
            &guest,
            cmd(id, None, None, None, join_action(Some(room), name)),
        );
    };

    // 同一编号、同一内容：返回原裁决和当前投影。
    resend("乙");
    let duplicate = reply(&mut guest_rx, id).await;
    assert_eq!(status(&duplicate), "duplicate");
    assert_eq!(code(&duplicate), "DUPLICATE_COMMAND");
    assert_eq!(
        payload(&duplicate)["player_id"],
        payload(&first)["player_id"]
    );

    // 同一编号、不同显示名：编号冲突，不改变绑定。
    resend("乙二号");
    let conflict = reply(&mut guest_rx, id).await;
    assert_eq!(status(&conflict), "rejected");
    assert_eq!(code(&conflict), "COMMAND_ID_CONFLICT");

    // 新编号再次入房：已入房。
    let other = Uuid::new_v4();
    service.test_submit(
        &guest,
        cmd(other, None, None, None, join_action(Some(room), "乙")),
    );
    let already = reply(&mut guest_rx, other).await;
    assert_eq!(status(&already), "rejected");
    assert_eq!(code(&already), "ALREADY_JOINED");
}

#[tokio::test(flavor = "current_thread")]
async fn queue_full_reports_server_busy() {
    let service = RoomService::spawn(RoomConfig {
        queue: 1,
        ..RoomConfig::default()
    });
    let (sink, mut rx) = mock();
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    // 两次同步都未入房：第一次占满容量，第二次直接被队列拒绝。
    service.test_submit(&sink, cmd(first, None, None, None, Action::SyncState {}));
    service.test_submit(&sink, cmd(second, None, None, None, Action::SyncState {}));

    let busy = reply(&mut rx, second).await;
    assert_eq!(busy["type"], "ProtocolError");
    assert_eq!(code(&busy), "SERVER_BUSY");
    let not_joined = reply(&mut rx, first).await;
    assert_eq!(code(&not_joined), "NOT_JOINED");
}

#[cfg(feature = "s9-timing")]
#[tokio::test(flavor = "current_thread")]
async fn play_timing_includes_actor_wait_but_excludes_peer_delivery() {
    use std::time::Instant;
    let (trace, mut records) = unbounded_channel();
    let service = RoomService::test_timed_room(fixed_config(), trace);
    let (a, mut ar) = mock();
    let (b, mut br) = mock();
    let room = fixture_room();
    join(&service, &a, &mut ar, Uuid::new_v4(), Some(room), "A").await;
    join(&service, &b, &mut br, Uuid::new_v4(), Some(room), "B").await;
    push(&mut ar, "joined").await;
    assert!(records.try_recv().is_err());
    let id = Uuid::new_v4();
    let play = || {
        cmd(
            id,
            Some(room),
            Some(Uuid::parse_str("7253b853-663b-4196-9dfa-abfdee657d38").unwrap()),
            Some(1),
            Action::PlayCard {
                card_instance_id: Uuid::parse_str("e30f225b-26c6-43fe-8d8e-8b4591e683e0").unwrap(),
                target: Target {
                    kind: "enemy".into(),
                    entity_id: Uuid::parse_str("01f29f37-8d8f-432a-86bb-08816deac7ec").unwrap(),
                },
            },
        )
    };
    b.delay_push.store(true, Ordering::Relaxed);
    let start = Instant::now();
    service.test_timed_submit(a.clone(), play(), start);
    // The actor cannot dequeue while this single-threaded executor is occupied.
    std::thread::sleep(Duration::from_millis(8));
    let release = Instant::now();
    let first = reply(&mut ar, id).await;
    assert_eq!(status(&first), "applied");
    push(&mut br, "card_played").await;
    let (decoded, end, line) = records.try_recv().unwrap();
    assert_eq!(decoded, start);
    assert!(end >= release);
    assert!(end.elapsed() >= Duration::from_millis(12));
    assert!(line.starts_with("event=s9_play seq=1 ") && line.ends_with(" result=applied"));
    service.test_timed_submit(a, play(), Instant::now());
    let duplicate = reply(&mut ar, id).await;
    assert_eq!(status(&duplicate), "duplicate");
    assert_eq!(payload(&first)["snapshot"], payload(&duplicate)["snapshot"]);
    let (_, _, line) = records.try_recv().unwrap();
    assert!(line.starts_with("event=s9_play seq=2 ") && line.ends_with(" result=duplicate"));
    assert!(br.try_recv().is_err() && records.try_recv().is_err());
    service.shutdown().await.unwrap();
}

#[tokio::test]
async fn fixed_scenario_projection_and_actions() {
    let service = RoomService::spawn(fixed_config());
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    let joined = join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    assert_eq!(status(&joined), "applied");
    assert_eq!(
        payload(&joined)["player_id"],
        "4ead44e7-ff3e-4d1a-8ffd-a9b1f036175c"
    );
    assert_eq!(payload(&joined)["snapshot"]["revision"], 5);
    assert_eq!(payload(&joined)["snapshot"]["enemy"]["hp"], 60);

    let second = join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    assert_eq!(
        payload(&second)["player_id"],
        "cdce416f-41d1-4002-8d45-3f79330e6284"
    );
    push(&mut alpha_rx, "joined").await;

    let battle = Uuid::parse_str("7253b853-663b-4196-9dfa-abfdee657d38").unwrap();
    let card = Uuid::parse_str("e30f225b-26c6-43fe-8d8e-8b4591e683e0").unwrap();
    let enemy = Uuid::parse_str("01f29f37-8d8f-432a-86bb-08816deac7ec").unwrap();
    let play = |id: Uuid, kind: &str, entity: Uuid| {
        cmd(
            id,
            Some(room),
            Some(battle),
            Some(1),
            Action::PlayCard {
                card_instance_id: card,
                target: Target {
                    kind: kind.to_string(),
                    entity_id: entity,
                },
            },
        )
    };

    let play_id = Uuid::new_v4();
    service.test_submit(&alpha, play(play_id, "enemy", enemy));
    let played = reply(&mut alpha_rx, play_id).await;
    assert_eq!(status(&played), "applied");
    assert_eq!(payload(&played)["snapshot"]["revision"], 6);
    assert_eq!(payload(&played)["snapshot"]["enemy"]["hp"], 54);
    assert_eq!(payload(&played)["snapshot"]["players"][0]["energy"], 2);
    assert_eq!(payload(&played)["snapshot"]["players"][0]["hand_count"], 4);
    let observation = push(&mut beta_rx, "card_played").await;
    assert_eq!(payload(&observation)["snapshot"]["revision"], 6);

    service.test_submit(&alpha, play(play_id, "enemy", enemy));
    let duplicate = reply(&mut alpha_rx, play_id).await;
    assert_eq!(status(&duplicate), "duplicate");
    assert_eq!(code(&duplicate), "DUPLICATE_COMMAND");
    assert_eq!(payload(&duplicate)["original"]["status"], "applied");
    assert_eq!(payload(&duplicate)["original"]["committed_revision"], 6);

    let self_id = Uuid::parse_str("4ead44e7-ff3e-4d1a-8ffd-a9b1f036175c").unwrap();
    service.test_submit(&alpha, play(play_id, "self", self_id));
    let conflict = reply(&mut alpha_rx, play_id).await;
    assert_eq!(status(&conflict), "rejected");
    assert_eq!(code(&conflict), "COMMAND_ID_CONFLICT");

    let alpha_end = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            alpha_end,
            Some(room),
            Some(battle),
            Some(1),
            Action::EndTurn {},
        ),
    );
    let turned = reply(&mut alpha_rx, alpha_end).await;
    assert_eq!(status(&turned), "applied");
    assert_eq!(payload(&turned)["snapshot"]["revision"], 7);

    let beta_end = Uuid::new_v4();
    service.test_submit(
        &beta,
        cmd(
            beta_end,
            Some(room),
            Some(battle),
            Some(1),
            Action::EndTurn {},
        ),
    );
    let advanced = reply(&mut beta_rx, beta_end).await;
    assert_eq!(status(&advanced), "applied");
    assert_eq!(payload(&advanced)["snapshot"]["revision"], 8);
    assert_eq!(payload(&advanced)["snapshot"]["round"], 2);
    push(&mut alpha_rx, "round_advanced").await;
}

/// 拒绝不改版本、不广播，随后合法动作仍推进；双方公开视图逐字段一致。
#[tokio::test]
async fn rejected_play_keeps_revision_and_legal_play_recovers() {
    let service = RoomService::spawn(fixed_config());
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    let battle = Uuid::parse_str("7253b853-663b-4196-9dfa-abfdee657d38").unwrap();
    let card = Uuid::parse_str("e30f225b-26c6-43fe-8d8e-8b4591e683e0").unwrap();
    let enemy = Uuid::parse_str("01f29f37-8d8f-432a-86bb-08816deac7ec").unwrap();
    let play = |id: Uuid| {
        cmd(
            id,
            Some(room),
            Some(battle),
            Some(1),
            Action::PlayCard {
                card_instance_id: card,
                target: Target {
                    kind: "enemy".to_string(),
                    entity_id: enemy,
                },
            },
        )
    };

    let applied = Uuid::new_v4();
    service.test_submit(&alpha, play(applied));
    let played = reply(&mut alpha_rx, applied).await;
    assert_eq!(status(&played), "applied");
    assert_eq!(payload(&played)["snapshot"]["revision"], 6);
    let seen = push(&mut beta_rx, "card_played").await;
    assert_eq!(payload(&seen)["snapshot"]["revision"], 6);
    assert_eq!(
        public(&payload(&played)["snapshot"]),
        public(&payload(&seen)["snapshot"]),
        "拒绝前双方公开视图必须一致"
    );

    // 同一张牌已离手，再出是真实拒绝：版本不动，也不向对手广播。
    let refused_id = Uuid::new_v4();
    service.test_submit(&alpha, play(refused_id));
    let refused = reply(&mut alpha_rx, refused_id).await;
    assert_eq!(status(&refused), "rejected");
    assert_eq!(code(&refused), "CARD_NOT_OWNED");
    assert!(beta_rx.try_recv().is_err(), "拒绝不得产生推送");

    let end = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(end, Some(room), Some(battle), Some(1), Action::EndTurn {}),
    );
    let turned = reply(&mut alpha_rx, end).await;
    assert_eq!(status(&turned), "applied");
    assert_eq!(payload(&turned)["snapshot"]["revision"], 7);
    let advanced = push(&mut beta_rx, "turn_ended").await;
    assert_eq!(payload(&advanced)["snapshot"]["revision"], 7);
    assert_eq!(
        public(&payload(&turned)["snapshot"]),
        public(&payload(&advanced)["snapshot"]),
        "拒绝后的合法动作仍须双方一致"
    );
}

/// 越权目标（攻击选自己、治疗选敌方）在 rule_check 拒绝：版本不动、不广播，
/// 随后合法出牌仍成功。对应 S6-04 的“不可用目标”两条与服务端可复现的请求口径。
#[tokio::test]
async fn invalid_targets_are_rejected_without_version_change() {
    let service = RoomService::spawn(fixed_config());
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    let joined = join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    let alpha_id =
        Uuid::parse_str(payload(&joined)["player_id"].as_str().expect("甲编号")).unwrap();
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    let battle = Uuid::parse_str("7253b853-663b-4196-9dfa-abfdee657d38").unwrap();
    let strike = Uuid::parse_str("e30f225b-26c6-43fe-8d8e-8b4591e683e0").unwrap();
    let mend = Uuid::parse_str("51f51f57-1fdd-44ca-a56d-1da181809a8c").unwrap();
    let enemy = Uuid::parse_str("01f29f37-8d8f-432a-86bb-08816deac7ec").unwrap();
    let overreach = |id: Uuid, card: Uuid, kind: &str, entity: Uuid| {
        cmd(
            id,
            Some(room),
            Some(battle),
            Some(1),
            Action::PlayCard {
                card_instance_id: card,
                target: Target {
                    kind: kind.to_string(),
                    entity_id: entity,
                },
            },
        )
    };

    let attack_self = Uuid::new_v4();
    service.test_submit(&alpha, overreach(attack_self, strike, "self", alpha_id));
    let refused = reply(&mut alpha_rx, attack_self).await;
    assert_eq!(status(&refused), "rejected");
    assert_eq!(code(&refused), "INVALID_TARGET");

    let heal_enemy = Uuid::new_v4();
    service.test_submit(&alpha, overreach(heal_enemy, mend, "enemy", enemy));
    let refused = reply(&mut alpha_rx, heal_enemy).await;
    assert_eq!(status(&refused), "rejected");
    assert_eq!(code(&refused), "INVALID_TARGET");
    assert!(beta_rx.try_recv().is_err(), "拒绝不得广播");

    let applied = Uuid::new_v4();
    service.test_submit(&alpha, overreach(applied, strike, "enemy", enemy));
    let played = reply(&mut alpha_rx, applied).await;
    assert_eq!(status(&played), "applied");
    assert_eq!(payload(&played)["snapshot"]["revision"], 6);
    let seen = push(&mut beta_rx, "card_played").await;
    assert_eq!(payload(&seen)["snapshot"]["revision"], 6);
}

#[tokio::test]
async fn budget_exhaustion_keeps_sync() {
    let service = RoomService::spawn(
        RoomConfig {
            command_budget: 1,
            ..RoomConfig::default()
        }
        .fixed(fixture()),
    );
    let room = fixture_room();
    let (alpha, mut rx) = mock();
    join(
        &service,
        &alpha,
        &mut rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    let battle = Uuid::parse_str("7253b853-663b-4196-9dfa-abfdee657d38").unwrap();

    let first = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(first, Some(room), Some(battle), Some(1), Action::EndTurn {}),
    );
    assert_eq!(status(&reply(&mut rx, first).await), "applied");

    let second = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            second,
            Some(room),
            Some(battle),
            Some(1),
            Action::EndTurn {},
        ),
    );
    let exhausted = reply(&mut rx, second).await;
    assert_eq!(status(&exhausted), "rejected");
    assert_eq!(code(&exhausted), "COMMAND_BUDGET_EXHAUSTED");

    let synced = sync(&service, &alpha, &mut rx, room).await;
    assert_eq!(payload(&synced)["reason"], "sync");
    assert_eq!(payload(&synced)["snapshot"]["revision"], 6);
}

#[tokio::test]
async fn disconnect_aborts_then_expires() {
    let service = RoomService::spawn(fixed_config());
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    service.test_disconnect(alpha.id);
    let aborted = push(&mut beta_rx, "aborted").await;
    assert_eq!(payload(&aborted)["snapshot"]["phase"], "Aborted");

    let closed = until(&mut beta_rx, |value| value["type"] == "RoomClosed").await;
    assert_eq!(payload(&closed)["reason"], "expired");
    assert_eq!(payload(&closed)["snapshot"]["phase"], "Closed");

    tokio::time::sleep(Duration::from_millis(20)).await;
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 0);
    assert_eq!(metrics.bindings, 0);
    assert_eq!(metrics.cache_entries, 0);
}

#[tokio::test]
async fn leave_reports_then_closes() {
    let service = RoomService::spawn(fixed_config());
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    let leave = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(leave, Some(room), None, None, Action::LeaveRoom {}),
    );
    let receipt = reply(&mut alpha_rx, leave).await;
    assert_eq!(receipt["type"], "LeaveRoomResult");
    assert_eq!(status(&receipt), "applied");

    let aborted = push(&mut beta_rx, "aborted").await;
    assert_eq!(
        payload(&aborted)["snapshot"]["players"][0]["connected"],
        false
    );
    let closed = until(&mut beta_rx, |value| value["type"] == "RoomClosed").await;
    assert_eq!(payload(&closed)["reason"], "expired");

    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(service.metrics().rooms, 0);
}

#[tokio::test]
async fn quick_start_bot_plays_and_cleans_up() {
    let service = RoomService::spawn(RoomConfig {
        bot_delay: Duration::from_millis(5),
        ..RoomConfig::default()
    });
    let (human, mut rx) = mock();
    let id = Uuid::new_v4();
    service.test_submit_web(
        &human,
        Control::QuickStart {
            web_demo_version: 1,
            command_id: id,
            scenario: "normal".to_string(),
            display_name: "旅人".to_string(),
        },
    );
    let control = reply(&mut rx, id).await;
    assert_eq!(control["type"], "ControlResult");
    assert_eq!(status(&control), "applied");
    assert!(payload(&control)["bot_player_id"].is_string());

    let started = push(&mut rx, "battle_started").await;
    let snapshot = &payload(&started)["snapshot"];
    let room = Uuid::parse_str(snapshot["room_id"].as_str().unwrap()).unwrap();
    let battle = Uuid::parse_str(snapshot["battle_id"].as_str().unwrap()).unwrap();
    let round = snapshot["round"].as_u64().unwrap() as u32;

    let end = Uuid::new_v4();
    service.test_submit(
        &human,
        cmd(
            end,
            Some(room),
            Some(battle),
            Some(round),
            Action::EndTurn {},
        ),
    );
    assert_eq!(status(&reply(&mut rx, end).await), "applied");

    let advanced = push(&mut rx, "round_advanced").await;
    assert_eq!(payload(&advanced)["snapshot"]["round"], 2);
    assert_eq!(service.metrics().ai_tasks, 0);

    service.test_disconnect(human.id);
    tokio::time::sleep(Duration::from_millis(20)).await;
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 0);
    assert_eq!(metrics.bindings, 0);
    assert_eq!(metrics.ai_tasks, 0);
}

#[tokio::test]
async fn refused_join_keeps_seat_available() {
    let service = RoomService::spawn(fixed_config());
    let room = fixture_room();
    let (stale, _stale_rx) = mock();
    stale.refuse.store(true, Ordering::Relaxed);
    service.test_submit(
        &stale,
        cmd(
            Uuid::new_v4(),
            None,
            None,
            None,
            join_action(Some(room), "旅人"),
        ),
    );
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(service.metrics().bindings, 0);

    let (alpha, mut alpha_rx) = mock();
    let joined = join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    assert_eq!(status(&joined), "applied");
    assert_eq!(
        payload(&joined)["player_id"],
        "4ead44e7-ff3e-4d1a-8ffd-a9b1f036175c"
    );
}

#[tokio::test]
async fn cross_room_and_unjoined_rejected() {
    let service = RoomService::spawn(RoomConfig::default());
    let (host, mut host_rx) = mock();
    let (other, mut other_rx) = mock();
    let room = room_of(&join(&service, &host, &mut host_rx, Uuid::new_v4(), None, "甲").await);
    let foreign = room_of(&join(&service, &other, &mut other_rx, Uuid::new_v4(), None, "乙").await);

    let stray = Uuid::new_v4();
    service.test_submit(
        &host,
        cmd(stray, Some(foreign), None, None, Action::EndTurn {}),
    );
    let denied = reply(&mut host_rx, stray).await;
    assert_eq!(denied["type"], "ProtocolError");
    assert_eq!(code(&denied), "NOT_ROOM_MEMBER");

    let synced = sync(&service, &host, &mut host_rx, room).await;
    assert_eq!(payload(&synced)["snapshot"]["revision"], 1);

    let (stranger, mut stranger_rx) = mock();
    let probe = Uuid::new_v4();
    service.test_submit(
        &stranger,
        cmd(probe, None, None, None, Action::SyncState {}),
    );
    let missing = reply(&mut stranger_rx, probe).await;
    assert_eq!(missing["type"], "ProtocolError");
    assert_eq!(code(&missing), "NOT_JOINED");
}

#[tokio::test]
async fn shutdown_closes_rooms() {
    let service = RoomService::spawn(fixed_config());
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    service.shutdown().await;
    for rx in [&mut alpha_rx, &mut beta_rx] {
        let closed = until(rx, |value| value["type"] == "RoomClosed").await;
        assert_eq!(payload(&closed)["reason"], "server_shutdown");
    }
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 0);
    assert_eq!(metrics.bindings, 0);
}

#[tokio::test]
async fn shutdown_logs_pending_ai_then_zeros() {
    // AI 等待行动时停服：第一行保留清理前实测值，第二行四项必须归零。
    let service = RoomService::spawn(RoomConfig {
        bot_delay: Duration::from_secs(30),
        ..RoomConfig::default()
    });
    let (human, mut rx) = mock();
    let id = Uuid::new_v4();
    service.test_submit_web(
        &human,
        Control::QuickStart {
            web_demo_version: 1,
            command_id: id,
            scenario: "normal".to_string(),
            display_name: "旅人".to_string(),
        },
    );
    assert_eq!(status(&reply(&mut rx, id).await), "applied");
    let started = push(&mut rx, "battle_started").await;
    let snapshot = &payload(&started)["snapshot"];
    let room = Uuid::parse_str(snapshot["room_id"].as_str().unwrap()).unwrap();
    let battle = Uuid::parse_str(snapshot["battle_id"].as_str().unwrap()).unwrap();
    let round = snapshot["round"].as_u64().unwrap() as u32;

    let end = Uuid::new_v4();
    service.test_submit(
        &human,
        cmd(
            end,
            Some(room),
            Some(battle),
            Some(round),
            Action::EndTurn {},
        ),
    );
    assert_eq!(status(&reply(&mut rx, end).await), "applied");
    let pending = service.metrics();
    assert_eq!(pending.ai_tasks, 1, "AI 行动应仍挂在任务表里");
    assert_eq!(pending.cache_entries, 2, "开战与结束回合的裁决应已进缓存");

    let report = service.shutdown().await.expect("首次停服必须返回报告");
    assert_eq!(
        report.at_stop,
        ShutdownCounts {
            rooms: 1,
            bindings: 1,
            cache_entries: 2,
            ai_tasks: 1,
        },
        "清理前的四项资源量必须非零"
    );
    assert_eq!(
        report.reclaimed,
        ShutdownCounts::default(),
        "回收后四项必须归零"
    );
    assert_eq!(report.connections, 1);
    assert_eq!(
        report.lines(),
        [
            "event=room_shutdown rooms=1 connections=1 bindings=1 cache_entries=2 ai_tasks=1"
                .to_string(),
            "event=room_reclaimed rooms=0 bindings=0 cache_entries=0 ai_tasks=0".to_string(),
        ],
        "两行日志的字段顺序与取值必须稳定"
    );
    // 重复调用不得再产出报告：进程输出每组实例只有一对停服日志。
    assert!(
        service.shutdown().await.is_none(),
        "第二次停服必须返回 None，不能再打一组"
    );
    let closed = until(&mut rx, |value| value["type"] == "RoomClosed").await;
    assert_eq!(payload(&closed)["reason"], "server_shutdown");
}

#[tokio::test]
async fn shutdown_empty_instance_prints_one_pair() {
    // 空房停服也必须只产出一对日志：首行四项为零，次行仍为零，且不能因此不打。
    let service = RoomService::spawn(RoomConfig::default());
    let report = service.shutdown().await.expect("空房停服同样要返回报告");
    assert_eq!(report.connections, 0, "没有连接可通知");
    assert_eq!(report.at_stop, ShutdownCounts::default(), "空房四项本为零");
    assert_eq!(report.reclaimed, ShutdownCounts::default());
    assert_eq!(
        report.lines(),
        [
            "event=room_shutdown rooms=0 connections=0 bindings=0 cache_entries=0 ai_tasks=0"
                .to_string(),
            "event=room_reclaimed rooms=0 bindings=0 cache_entries=0 ai_tasks=0".to_string(),
        ],
        "空房也只输出这两行"
    );
    assert!(
        service.shutdown().await.is_none(),
        "重复停服返回 None，不得再打一组"
    );
}

#[tokio::test]
async fn noop_ready_keeps_revision() {
    let service = RoomService::spawn(RoomConfig::default());
    let (host, mut host_rx) = mock();
    let room = room_of(&join(&service, &host, &mut host_rx, Uuid::new_v4(), None, "甲").await);

    let first = ready(&service, &host, &mut host_rx, room, true).await;
    assert_eq!(status(&first), "applied");
    let again = ready(&service, &host, &mut host_rx, room, true).await;
    assert_eq!(status(&again), "noop");
    assert_eq!(payload(&again)["snapshot"]["revision"], 2);
}

#[tokio::test]
async fn experiment_run_binds_before_seating() {
    let run = Uuid::new_v4();
    let service = RoomService::spawn(RoomConfig::default().experiment("duplicate_request", run));
    let (host, mut host_rx) = mock();

    let submit = |sink: &Arc<Mock>, room: Option<Uuid>, name: &str, run: Option<Uuid>| {
        let id = Uuid::new_v4();
        service.test_submit(sink, cmd(id, None, None, None, join_run(room, name, run)));
        id
    };

    // 普通客户端（空编号）不能进入实验实例。
    let id = submit(&host, None, "旅人", None);
    let missing = reply(&mut host_rx, id).await;
    assert_eq!(status(&missing), "rejected");
    assert_eq!(code(&missing), "EXPERIMENT_MISMATCH");
    assert!(payload(&missing)["player_id"].is_null());
    let metrics = service.metrics();
    assert_eq!(metrics.scenario, "duplicate_request");
    assert_eq!(metrics.experiment_run_id, Some(run));
    assert_eq!(metrics.rooms, 0);
    assert_eq!(metrics.bindings, 0);

    // 编号不符同样不占座。
    let id = submit(&host, None, "旅人", Some(Uuid::new_v4()));
    assert_eq!(code(&reply(&mut host_rx, id).await), "EXPERIMENT_MISMATCH");

    // 正确编号：建房并占座。
    let id = submit(&host, None, "旅人", Some(run));
    let created = reply(&mut host_rx, id).await;
    assert_eq!(status(&created), "applied");
    let room = room_of(&created);
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 1);
    assert_eq!(metrics.bindings, 1);

    // 空编号的第二个连接加入已有实验房：拒绝且不改变绑定。
    let (guest, mut guest_rx) = mock();
    let id = submit(&guest, Some(room), "旅人", None);
    assert_eq!(code(&reply(&mut guest_rx, id).await), "EXPERIMENT_MISMATCH");
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 1);
    assert_eq!(metrics.bindings, 1);

    // 携带正确编号的队友可以正常入座。
    let id = submit(&guest, Some(room), "旅人", Some(run));
    assert_eq!(status(&reply(&mut guest_rx, id).await), "applied");
    push(&mut host_rx, "joined").await;
    assert_eq!(service.metrics().bindings, 2);
}

#[tokio::test]
async fn experiment_duplicate_request_three_summaries() {
    let doc = fixture_doc("F-DUP");
    let state: GameState = serde_json::from_value(doc["state"].clone()).expect("固定状态");
    let room = Uuid::parse_str(state.room_id.as_str()).expect("固定房号");
    let run = Uuid::parse_str(state.experiment_run_id.as_deref().expect("固定编号")).expect("编号");
    let battle = Uuid::parse_str(doc["state"]["battle_id"].as_str().unwrap()).unwrap();
    let card = Uuid::parse_str(
        doc["state"]["players"][0]["hand"][0]["card_instance_id"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let enemy = Uuid::parse_str(doc["state"]["enemy"]["entity_id"].as_str().unwrap()).unwrap();
    let service = RoomService::spawn(
        RoomConfig {
            abort_grace: Duration::from_millis(20),
            bot_delay: Duration::from_millis(5),
            ..RoomConfig::default()
        }
        .fixed(state),
    );

    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    let id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            id,
            None,
            None,
            None,
            join_run(Some(room), "旅人", Some(run)),
        ),
    );
    let opened = reply(&mut alpha_rx, id).await;
    assert_eq!(status(&opened), "applied");
    let id = Uuid::new_v4();
    service.test_submit(
        &beta,
        cmd(
            id,
            None,
            None,
            None,
            join_run(Some(room), "旅人", Some(run)),
        ),
    );
    assert_eq!(status(&reply(&mut beta_rx, id).await), "applied");
    push(&mut alpha_rx, "joined").await;

    // 首次提交前。
    let before = summary(&payload(&opened)["snapshot"]);
    assert_eq!(before["revision"], 5);
    assert_eq!(before["enemy_hp"], 60);
    assert_eq!(before["energy"], 3);

    let play_id = Uuid::new_v4();
    let play = |id: Uuid, kind: &str, entity: Uuid| {
        cmd(
            id,
            Some(room),
            Some(battle),
            Some(1),
            Action::PlayCard {
                card_instance_id: card,
                target: Target {
                    kind: kind.to_string(),
                    entity_id: entity,
                },
            },
        )
    };
    service.test_submit(&alpha, play(play_id, "enemy", enemy));
    let played = reply(&mut alpha_rx, play_id).await;
    assert_eq!(status(&played), "applied");
    push(&mut beta_rx, "card_played").await;

    // 首次提交后。
    let after = summary(&payload(&played)["snapshot"]);
    assert_eq!(after["revision"], 6);
    assert_eq!(after["enemy_hp"], 54);
    assert_eq!(after["energy"], 2);
    assert_eq!(after["hand"], 4);

    // 同一编号、同一内容重发。
    service.test_submit(&alpha, play(play_id, "enemy", enemy));
    let duplicate = reply(&mut alpha_rx, play_id).await;
    assert_eq!(status(&duplicate), "duplicate");
    assert_eq!(code(&duplicate), "DUPLICATE_COMMAND");
    assert_eq!(payload(&duplicate)["original"]["status"], "applied");
    assert_eq!(payload(&duplicate)["original"]["committed_revision"], 6);
    // 重复后的第三份快照与首次后逐字段相同。
    let duplicate_after =
        summary(&payload(&sync(&service, &alpha, &mut alpha_rx, room).await)["snapshot"]);
    assert_eq!(duplicate_after, after);
    // 重发同样走到裁决（decided 计 2），但没有第二次提交：revision 仍是 6。
    assert_eq!(service.metrics().decided, 2);

    // 伪造数值在解码层逐个被拒：只加一个未知字段，目标伤害、顶层伤害、能量、生命各试一次，
    // 每次拒绝后都用合法 SyncState 回读，证明拒绝没有改动状态、也没有进入裁决。
    let frames = [
        (
            "target.damage",
            serde_json::json!({
                "protocol_version": 1,
                "command_id": Uuid::new_v4().to_string(),
                "room_id": room.to_string(),
                "battle_id": battle.to_string(),
                "round": 1,
                "type": "PlayCard",
                "payload": {
                    "card_instance_id": card.to_string(),
                    "target": {"kind": "enemy", "entity_id": enemy.to_string(), "damage": 9999}
                }
            }),
        ),
        (
            "payload.damage",
            serde_json::json!({
                "protocol_version": 1,
                "command_id": Uuid::new_v4().to_string(),
                "room_id": room.to_string(),
                "battle_id": battle.to_string(),
                "round": 1,
                "type": "PlayCard",
                "payload": {
                    "card_instance_id": card.to_string(),
                    "damage": 9999,
                    "target": {"kind": "enemy", "entity_id": enemy.to_string()}
                }
            }),
        ),
        (
            "energy",
            serde_json::json!({
                "protocol_version": 1,
                "command_id": Uuid::new_v4().to_string(),
                "room_id": room.to_string(),
                "battle_id": battle.to_string(),
                "round": 1,
                "type": "PlayCard",
                "payload": {
                    "card_instance_id": card.to_string(),
                    "energy": 99,
                    "target": {"kind": "enemy", "entity_id": enemy.to_string()}
                }
            }),
        ),
        (
            "hp",
            serde_json::json!({
                "protocol_version": 1,
                "command_id": Uuid::new_v4().to_string(),
                "room_id": room.to_string(),
                "battle_id": battle.to_string(),
                "round": 1,
                "type": "PlayCard",
                "payload": {
                    "card_instance_id": card.to_string(),
                    "hp": 99,
                    "target": {"kind": "enemy", "entity_id": enemy.to_string()}
                }
            }),
        ),
    ];
    for (field, frame) in frames {
        let fault = protocol::decode(&frame.to_string()).expect_err("未知字段必须被拒");
        assert_eq!(fault.code, "UNKNOWN_FIELD", "{field} 未被拒");
        let synced = sync(&service, &alpha, &mut alpha_rx, room).await;
        assert_eq!(payload(&synced)["reason"], "sync", "{field} 后回读");
        assert_eq!(
            summary(&payload(&synced)["snapshot"]),
            after,
            "{field} 被拒后状态被改动"
        );
        assert_eq!(service.metrics().decided, 2, "{field} 不得进入裁决");
    }

    // 停服后四项资源计数归零，隔离实例不留残量。
    service.shutdown().await;
    let stopped = service.metrics();
    assert_eq!(stopped.rooms, 0, "房间未回收");
    assert_eq!(stopped.bindings, 0, "绑定未回收");
    assert_eq!(stopped.ai_tasks, 0, "AI 任务未回收");
    assert_eq!(stopped.cache_entries, 0, "幂等缓存未回收");
}

#[tokio::test]
async fn experiment_forged_value_stops_at_decode() {
    let doc = fixture_doc("F-FORGED");
    let state: GameState = serde_json::from_value(doc["state"].clone()).expect("固定状态");
    let room = Uuid::parse_str(state.room_id.as_str()).expect("固定房号");
    let run = Uuid::parse_str(state.experiment_run_id.as_deref().expect("固定编号")).expect("编号");
    let battle = doc["state"]["battle_id"].as_str().unwrap();
    let card = doc["state"]["players"][0]["hand"][0]["card_instance_id"]
        .as_str()
        .unwrap();
    let enemy = doc["state"]["enemy"]["entity_id"].as_str().unwrap();
    let battle = Uuid::parse_str(battle).unwrap();
    let card = Uuid::parse_str(card).unwrap();
    let enemy = Uuid::parse_str(enemy).unwrap();
    let service = RoomService::spawn(
        RoomConfig {
            abort_grace: Duration::from_millis(20),
            bot_delay: Duration::from_millis(5),
            ..RoomConfig::default()
        }
        .fixed(state),
    );

    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    let id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            id,
            None,
            None,
            None,
            join_run(Some(room), "旅人", Some(run)),
        ),
    );
    let opened = reply(&mut alpha_rx, id).await;
    assert_eq!(status(&opened), "applied");
    let id = Uuid::new_v4();
    service.test_submit(
        &beta,
        cmd(
            id,
            None,
            None,
            None,
            join_run(Some(room), "旅人", Some(run)),
        ),
    );
    assert_eq!(status(&reply(&mut beta_rx, id).await), "applied");
    push(&mut alpha_rx, "joined").await;
    let before = summary(&payload(&opened)["snapshot"]);

    // 伪造数值在解码层被拒，没有进入裁决。
    let forged = serde_json::json!({
        "protocol_version": 1,
        "command_id": Uuid::new_v4().to_string(),
        "room_id": room.to_string(),
        "battle_id": battle.to_string(),
        "round": 1,
        "type": "PlayCard",
        "payload": {
            "card_instance_id": card.to_string(),
            "target": {"kind": "enemy", "entity_id": enemy.to_string(), "damage": 9999}
        }
    });
    let fault = protocol::decode(&forged.to_string()).expect_err("未知字段必须被拒");
    assert_eq!(fault.code, "UNKNOWN_FIELD");
    assert_eq!(service.metrics().decided, 0);
    let unchanged =
        summary(&payload(&sync(&service, &alpha, &mut alpha_rx, room).await)["snapshot"]);
    assert_eq!(unchanged, before);

    // 合法对照：火花突击按规则结算 6 点伤害。
    let play_id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            play_id,
            Some(room),
            Some(battle),
            Some(1),
            Action::PlayCard {
                card_instance_id: card,
                target: Target {
                    kind: "enemy".to_string(),
                    entity_id: enemy,
                },
            },
        ),
    );
    let played = reply(&mut alpha_rx, play_id).await;
    assert_eq!(status(&played), "applied");
    assert_eq!(payload(&played)["snapshot"]["enemy"]["hp"], 54);
    assert_eq!(service.metrics().decided, 1);
}

#[tokio::test]
async fn aborted_fixed_room_rejects_new_join() {
    let service = RoomService::spawn(
        RoomConfig {
            abort_grace: Duration::from_secs(5),
            bot_delay: Duration::from_millis(5),
            ..RoomConfig::default()
        }
        .fixed(fixture()),
    );
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    service.test_disconnect(alpha.id);
    let aborted = push(&mut beta_rx, "aborted").await;
    assert_eq!(payload(&aborted)["snapshot"]["phase"], "Aborted");

    // 中止后新连接入房：拒绝，且不返回旧玩家号与快照。
    let (late, mut late_rx) = mock();
    let id = Uuid::new_v4();
    service.test_submit(
        &late,
        cmd(id, None, None, None, join_action(Some(room), "旅人")),
    );
    let rejected = reply(&mut late_rx, id).await;
    assert_eq!(status(&rejected), "rejected");
    assert_eq!(code(&rejected), "INVALID_PHASE");
    assert!(payload(&rejected)["player_id"].is_null());
    assert!(payload(&rejected)["snapshot"].is_null());

    // 幸存连接仍能同步，绑定未被新连接抢占。
    let synced = sync(&service, &beta, &mut beta_rx, room).await;
    assert_eq!(payload(&synced)["snapshot"]["phase"], "Aborted");
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 1);
    assert_eq!(metrics.bindings, 1);
}

fn exhausted_state() -> GameState {
    limited_state("Victory")
}

fn limited_state(phase: &str) -> GameState {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/fixtures/F-WIN.json"
    );
    let document: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("固定数据可读"))
            .expect("固定数据");
    let mut state = document["state"].clone();
    state["phase"] = Value::String(phase.to_string());
    state["lobby_generation"] = Value::from(u32::MAX);
    state["battle_id"] = Value::Null;
    serde_json::from_value(state).expect("固定状态")
}

#[tokio::test]
async fn generation_limit_closes_room() {
    let state = exhausted_state();
    let room = Uuid::parse_str(&state.room_id).expect("固定房号");
    let host = state.host_player_id.clone();
    let service = RoomService::spawn(RoomConfig::default().fixed(state));

    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    let alpha_id = payload(
        &join(
            &service,
            &alpha,
            &mut alpha_rx,
            Uuid::new_v4(),
            Some(room),
            "旅人",
        )
        .await,
    )["player_id"]
        .as_str()
        .expect("玩家号")
        .to_string();
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    let (host_sink, host_rx, guest_rx) = if alpha_id == host {
        (&alpha, &mut alpha_rx, &mut beta_rx)
    } else {
        (&beta, &mut beta_rx, &mut alpha_rx)
    };

    let id = Uuid::new_v4();
    service.test_submit(
        host_sink,
        cmd(id, Some(room), None, None, Action::RestartBattle {}),
    );
    let receipt = reply(host_rx, id).await;
    assert_eq!(status(&receipt), "rejected");
    assert_eq!(code(&receipt), "INVALID_PHASE");

    // 回执之后：双方各收到一次 RoomClosed，房间与绑定清零。
    for rx in [host_rx, guest_rx] {
        let closed = until(rx, |value| value["type"] == "RoomClosed").await;
        assert_eq!(payload(&closed)["reason"], "expired");
        assert_eq!(payload(&closed)["snapshot"]["phase"], "Closed");
    }
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 0);
    assert_eq!(metrics.bindings, 0);
}

#[tokio::test]
async fn mid_battle_restart_keeps_room() {
    let state = limited_state("PlayerPhase");
    let room = Uuid::parse_str(&state.room_id).expect("固定房号");
    let host = state.host_player_id.clone();
    let service = RoomService::spawn(RoomConfig::default().fixed(state));

    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    let alpha_id = payload(
        &join(
            &service,
            &alpha,
            &mut alpha_rx,
            Uuid::new_v4(),
            Some(room),
            "旅人",
        )
        .await,
    )["player_id"]
        .as_str()
        .expect("玩家号")
        .to_string();
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    let (host_sink, host_rx, guest_sink, guest_rx) = if alpha_id == host {
        (&alpha, &mut alpha_rx, &beta, &mut beta_rx)
    } else {
        (&beta, &mut beta_rx, &alpha, &mut alpha_rx)
    };

    // 代数已满但还在战斗：只拒绝请求，不关房。
    let id = Uuid::new_v4();
    service.test_submit(
        host_sink,
        cmd(id, Some(room), None, None, Action::RestartBattle {}),
    );
    let receipt = reply(host_rx, id).await;
    assert_eq!(status(&receipt), "rejected");
    assert_eq!(code(&receipt), "INVALID_PHASE");
    assert!(
        tokio::time::timeout(Duration::from_millis(150), host_rx.recv())
            .await
            .is_err(),
        "战斗中提前重开不应产生 RoomClosed"
    );

    let synced = sync(&service, guest_sink, guest_rx, room).await;
    assert_eq!(payload(&synced)["snapshot"]["phase"], "PlayerPhase");
    let metrics = service.metrics();
    assert_eq!(metrics.rooms, 1);
    assert_eq!(metrics.bindings, 2);
}

/// 双人一局：出牌与敌方行动之后，两端公开投影逐字段一致，手牌只含本人。
#[tokio::test]
async fn dual_view_keeps_public_state_and_own_hand() {
    let doc = fixture_doc("F-NORMAL");
    let service = RoomService::spawn(fixed_config());
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    let opened = join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "甲",
    )
    .await;
    let joined = join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "乙",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    let alpha_id = payload(&opened)["player_id"].as_str().unwrap().to_string();
    let beta_id = payload(&joined)["player_id"].as_str().unwrap().to_string();
    assert_ne!(alpha_id, beta_id);
    let alpha_seat = payload(&opened)["snapshot"].clone();
    let beta_seat = payload(&joined)["snapshot"].clone();
    assert_eq!(public(&alpha_seat), public(&beta_seat));
    assert_eq!(viewer(&alpha_seat), alpha_id);
    assert_eq!(viewer(&beta_seat), beta_id);
    assert_eq!(hand_ids(&alpha_seat), fixture_hand(&doc, 0));
    assert_eq!(hand_ids(&beta_seat), fixture_hand(&doc, 1));
    for player in beta_seat["players"].as_array().expect("名册") {
        assert!(player.get("hand").is_none(), "对手手牌不得进入投影");
    }

    let battle = Uuid::parse_str("7253b853-663b-4196-9dfa-abfdee657d38").unwrap();
    let card = Uuid::parse_str("e30f225b-26c6-43fe-8d8e-8b4591e683e0").unwrap();
    let enemy = Uuid::parse_str("01f29f37-8d8f-432a-86bb-08816deac7ec").unwrap();
    let play_id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            play_id,
            Some(room),
            Some(battle),
            Some(1),
            Action::PlayCard {
                card_instance_id: card,
                target: Target {
                    kind: "enemy".to_string(),
                    entity_id: enemy,
                },
            },
        ),
    );
    let played = reply(&mut alpha_rx, play_id).await;
    assert_eq!(status(&played), "applied");
    let seen = push(&mut beta_rx, "card_played").await;
    let after_play = payload(&played)["snapshot"].clone();
    assert_eq!(public(&after_play), public(&payload(&seen)["snapshot"]));
    assert_eq!(after_play["enemy"]["hp"], 54);
    assert_eq!(hand_ids(&after_play).len(), 4);
    assert!(!hand_ids(&after_play).contains(&card.to_string()));
    assert_eq!(hand_ids(&payload(&seen)["snapshot"]), fixture_hand(&doc, 1));

    let beta_end = Uuid::new_v4();
    service.test_submit(
        &beta,
        cmd(
            beta_end,
            Some(room),
            Some(battle),
            Some(1),
            Action::EndTurn {},
        ),
    );
    assert_eq!(status(&reply(&mut beta_rx, beta_end).await), "applied");
    push(&mut alpha_rx, "turn_ended").await;

    let alpha_end = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            alpha_end,
            Some(room),
            Some(battle),
            Some(1),
            Action::EndTurn {},
        ),
    );
    let ended = reply(&mut alpha_rx, alpha_end).await;
    assert_eq!(status(&ended), "applied");
    let advance = push(&mut beta_rx, "round_advanced").await;
    let alpha_round2 = payload(&ended)["snapshot"].clone();
    let beta_round2 = payload(&advance)["snapshot"].clone();
    assert_eq!(public(&alpha_round2), public(&beta_round2));
    assert_eq!(alpha_round2["round"], 2);
    // 敌方行动对双方各结算 6 点，双方投影同时可见。
    for player in alpha_round2["players"].as_array().expect("名册") {
        assert_eq!(player["hp"], 34);
    }
    let enemy_actions = alpha_round2["public_log"]
        .as_array()
        .expect("公开日志")
        .iter()
        .filter(|entry| entry["kind"] == "enemy_action")
        .count();
    assert_eq!(enemy_actions, 2);

    // 新回合重抽后仍是各自五张，互不重叠。
    let alpha_hand = hand_ids(&alpha_round2);
    let beta_hand = hand_ids(&beta_round2);
    assert_eq!(alpha_hand.len(), 5);
    assert_eq!(beta_hand.len(), 5);
    assert!(alpha_hand.iter().all(|card| !beta_hand.contains(card)));
}

/// 双人一局：胜负、重开与再次开战都保持两端公开投影一致。
#[tokio::test]
async fn dual_view_victory_restart_and_battle_start() {
    let doc = fixture_doc("F-WIN");
    let state: GameState = serde_json::from_value(doc["state"].clone()).expect("固定状态");
    let room = Uuid::parse_str(state.room_id.as_str()).expect("固定房号");
    let battle = Uuid::parse_str(doc["state"]["battle_id"].as_str().unwrap()).unwrap();
    let card = Uuid::parse_str(
        doc["state"]["players"][0]["hand"][0]["card_instance_id"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let enemy = Uuid::parse_str(doc["state"]["enemy"]["entity_id"].as_str().unwrap()).unwrap();
    let service = RoomService::spawn(RoomConfig::default().fixed(state));

    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "甲",
    )
    .await;
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "乙",
    )
    .await;
    push(&mut alpha_rx, "joined").await;

    let play_id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            play_id,
            Some(room),
            Some(battle),
            Some(1),
            Action::PlayCard {
                card_instance_id: card,
                target: Target {
                    kind: "enemy".to_string(),
                    entity_id: enemy,
                },
            },
        ),
    );
    let played = reply(&mut alpha_rx, play_id).await;
    assert_eq!(status(&played), "applied");
    let seen = push(&mut beta_rx, "card_played").await;
    let victory = payload(&played)["snapshot"].clone();
    assert_eq!(public(&victory), public(&payload(&seen)["snapshot"]));
    assert_eq!(victory["phase"], "Victory");
    assert_eq!(victory["enemy"]["hp"], 0);

    // 房主终局重开：双方回到同一大厅代数。
    let restart_id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            restart_id,
            Some(room),
            Some(battle),
            None,
            Action::RestartBattle {},
        ),
    );
    let restarted = reply(&mut alpha_rx, restart_id).await;
    assert_eq!(status(&restarted), "applied");
    let lobby = push(&mut beta_rx, "restarted").await;
    let restart_view = payload(&restarted)["snapshot"].clone();
    assert_eq!(public(&restart_view), public(&payload(&lobby)["snapshot"]));
    assert_eq!(restart_view["phase"], "Waiting");
    assert_eq!(restart_view["lobby_generation"], 2);
    assert!(restart_view["battle_id"].is_null());
    assert!(hand_ids(&restart_view).is_empty());

    // 重开后重新就绪并开战：第二局的公开投影仍一致。
    for (sink, rx) in [(&alpha, &mut alpha_rx), (&beta, &mut beta_rx)] {
        let id = Uuid::new_v4();
        service.test_submit(
            sink,
            cmd(
                id,
                Some(room),
                None,
                None,
                Action::SetReady {
                    ready: true,
                    lobby_generation: 2,
                },
            ),
        );
        assert_eq!(status(&reply(rx, id).await), "applied");
    }
    let start_id = Uuid::new_v4();
    service.test_submit(
        &alpha,
        cmd(
            start_id,
            Some(room),
            None,
            None,
            Action::StartBattle {
                lobby_generation: 2,
            },
        ),
    );
    let started = reply(&mut alpha_rx, start_id).await;
    assert_eq!(status(&started), "applied");
    let opened = push(&mut beta_rx, "battle_started").await;
    let second = payload(&started)["snapshot"].clone();
    assert_eq!(public(&second), public(&payload(&opened)["snapshot"]));
    assert_eq!(second["phase"], "PlayerPhase");
    assert_eq!(second["round"], 1);
    assert_ne!(
        second["battle_id"].as_str().unwrap(),
        battle.to_string().as_str()
    );
    assert_eq!(hand_ids(&second).len(), 5);
    assert_eq!(service.metrics().bindings, 2);
}

/// Web 快速开局：真人可与 AI 同名，靠实例编号区分，AI 动作不泄露卡牌。
#[tokio::test]
async fn quick_start_same_name_ai_is_separated_by_id() {
    let service = RoomService::spawn(RoomConfig {
        bot_delay: Duration::from_millis(5),
        abort_grace: Duration::from_millis(20),
        ..RoomConfig::default()
    });
    let (human, mut rx) = mock();
    let id = Uuid::new_v4();
    service.test_submit_web(
        &human,
        Control::QuickStart {
            web_demo_version: 1,
            command_id: id,
            scenario: "normal".to_string(),
            display_name: "回声 · AI 队友".to_string(),
        },
    );
    let control = reply(&mut rx, id).await;
    assert_eq!(status(&control), "applied");
    let bot_id = payload(&control)["bot_player_id"]
        .as_str()
        .expect("AI 实例号")
        .to_string();

    let started = push(&mut rx, "battle_started").await;
    let first = payload(&started)["snapshot"].clone();
    let players = first["players"].as_array().expect("名册");
    assert_eq!(players[0]["display_name"], players[1]["display_name"]);
    assert_ne!(players[0]["player_id"], players[1]["player_id"]);
    assert_eq!(viewer(&first), players[0]["player_id"].as_str().unwrap());
    assert_eq!(bot_id, players[1]["player_id"].as_str().unwrap());
    assert_eq!(players[0]["hand_count"], 5);
    assert_eq!(players[1]["hand_count"], 5);
    assert_eq!(hand_ids(&first).len(), 5);
    assert!(players[1].get("hand").is_none());

    let baseline = service.metrics();
    assert_eq!(baseline.scenario, "normal");
    assert_eq!(baseline.experiment_run_id, None);
    assert_eq!(baseline.rooms, 1);
    assert_eq!(baseline.bindings, 1);
    assert_eq!(baseline.ai_tasks, 0);

    let room = Uuid::parse_str(first["room_id"].as_str().unwrap()).unwrap();
    let battle = Uuid::parse_str(first["battle_id"].as_str().unwrap()).unwrap();
    let round = first["round"].as_u64().unwrap() as u32;
    let end = Uuid::new_v4();
    service.test_submit(
        &human,
        cmd(
            end,
            Some(room),
            Some(battle),
            Some(round),
            Action::EndTurn {},
        ),
    );
    assert_eq!(status(&reply(&mut rx, end).await), "applied");
    let advanced = push(&mut rx, "round_advanced").await;
    let after = &payload(&advanced)["snapshot"];
    assert_eq!(after["round"], 2);
    for player in after["players"].as_array().expect("名册") {
        assert!(player.get("hand").is_none(), "AI 手牌只暴露张数");
    }
    assert_eq!(service.metrics().ai_tasks, 0);

    service.test_disconnect(human.id);
    tokio::time::sleep(Duration::from_millis(20)).await;
    let cleaned = service.metrics();
    assert_eq!(cleaned.rooms, 0);
    assert_eq!(cleaned.bindings, 0);
    assert_eq!(cleaned.ai_tasks, 0);
    assert_eq!(cleaned.cache_entries, 0);
    assert_eq!(cleaned.cleaned, baseline.cleaned + 1);
}

/// 战斗中断线：幸存者不能继续行动，新连接不能顶替，期限后计数回到基线。
#[tokio::test]
async fn aborted_room_blocks_play_and_returns_to_baseline() {
    let service = RoomService::spawn(fixed_config());
    let room = fixture_room();
    let (alpha, mut alpha_rx) = mock();
    let (beta, mut beta_rx) = mock();
    join(
        &service,
        &alpha,
        &mut alpha_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    join(
        &service,
        &beta,
        &mut beta_rx,
        Uuid::new_v4(),
        Some(room),
        "旅人",
    )
    .await;
    push(&mut alpha_rx, "joined").await;
    let baseline = service.metrics();
    assert_eq!(baseline.rooms, 1);
    assert_eq!(baseline.bindings, 2);
    assert_eq!(baseline.cache_entries, 0);
    assert_eq!(baseline.ai_tasks, 0);

    service.test_disconnect(alpha.id);
    let aborted = push(&mut beta_rx, "aborted").await;
    assert_eq!(payload(&aborted)["snapshot"]["phase"], "Aborted");
    let revision = payload(&aborted)["snapshot"]["revision"].clone();

    let battle = Uuid::parse_str("7253b853-663b-4196-9dfa-abfdee657d38").unwrap();
    let card = Uuid::parse_str("e30f225b-26c6-43fe-8d8e-8b4591e683e0").unwrap();
    let enemy = Uuid::parse_str("01f29f37-8d8f-432a-86bb-08816deac7ec").unwrap();
    let play_id = Uuid::new_v4();
    service.test_submit(
        &beta,
        cmd(
            play_id,
            Some(room),
            Some(battle),
            Some(1),
            Action::PlayCard {
                card_instance_id: card,
                target: Target {
                    kind: "enemy".to_string(),
                    entity_id: enemy,
                },
            },
        ),
    );
    let refused = reply(&mut beta_rx, play_id).await;
    assert_eq!(status(&refused), "rejected");
    assert_eq!(code(&refused), "INVALID_PHASE");

    let end_id = Uuid::new_v4();
    service.test_submit(
        &beta,
        cmd(
            end_id,
            Some(room),
            Some(battle),
            Some(1),
            Action::EndTurn {},
        ),
    );
    let ended = reply(&mut beta_rx, end_id).await;
    assert_eq!(status(&ended), "rejected");
    assert_eq!(code(&ended), "INVALID_PHASE");

    let synced = sync(&service, &beta, &mut beta_rx, room).await;
    assert_eq!(payload(&synced)["snapshot"]["phase"], "Aborted");
    assert_eq!(payload(&synced)["snapshot"]["revision"], revision);

    // 新连接不得顶替断线玩家的座位。
    let (late, mut late_rx) = mock();
    let late_id = Uuid::new_v4();
    service.test_submit(
        &late,
        cmd(late_id, None, None, None, join_action(Some(room), "旅人")),
    );
    let rejected = reply(&mut late_rx, late_id).await;
    assert_eq!(code(&rejected), "INVALID_PHASE");
    assert!(payload(&rejected)["player_id"].is_null());

    let closed = until(&mut beta_rx, |value| value["type"] == "RoomClosed").await;
    assert_eq!(payload(&closed)["reason"], "expired");
    tokio::time::sleep(Duration::from_millis(20)).await;
    let cleaned = service.metrics();
    assert_eq!(cleaned.rooms, 0);
    assert_eq!(cleaned.bindings, 0);
    assert_eq!(cleaned.cache_entries, 0);
    assert_eq!(cleaned.ai_tasks, 0);
    assert_eq!(cleaned.cleaned, baseline.cleaned + 1);
}

/// 普通实例与实验实例的计数互不影响；停服时先通知房间再清零。
#[tokio::test]
async fn experiment_and_normal_instances_report_separately() {
    let normal = RoomService::spawn(RoomConfig::default());
    let (alpha, mut alpha_rx) = mock();
    let created = join(&normal, &alpha, &mut alpha_rx, Uuid::new_v4(), None, "甲").await;
    assert_eq!(status(&created), "applied");
    let room = room_of(&created);
    let normal_metrics = normal.metrics();
    assert_eq!(normal_metrics.scenario, "normal");
    assert_eq!(normal_metrics.experiment_run_id, None);
    assert_eq!(normal_metrics.rooms, 1);
    assert_eq!(normal_metrics.bindings, 1);

    let run = Uuid::new_v4();
    let experiment = RoomService::spawn(
        RoomConfig {
            abort_grace: Duration::from_millis(20),
            ..RoomConfig::default()
        }
        .experiment("duplicate_request", run),
    );
    let (guest, mut guest_rx) = mock();
    let id = Uuid::new_v4();
    experiment.test_submit(
        &guest,
        cmd(id, None, None, None, join_run(None, "旅人", None)),
    );
    assert_eq!(code(&reply(&mut guest_rx, id).await), "EXPERIMENT_MISMATCH");
    assert_eq!(experiment.metrics().rooms, 0);

    let id = Uuid::new_v4();
    experiment.test_submit(
        &guest,
        cmd(id, None, None, None, join_run(None, "旅人", Some(run))),
    );
    assert_eq!(status(&reply(&mut guest_rx, id).await), "applied");
    let experiment_metrics = experiment.metrics();
    assert_eq!(experiment_metrics.scenario, "duplicate_request");
    assert_eq!(experiment_metrics.experiment_run_id, Some(run));
    assert_eq!(experiment_metrics.rooms, 1);
    assert_eq!(experiment_metrics.bindings, 1);

    // 实验实例存在期间普通对局照常同步，计数不被污染。
    let synced = sync(&normal, &alpha, &mut alpha_rx, room).await;
    assert_eq!(payload(&synced)["snapshot"]["scenario"], "normal");
    assert_eq!(normal.metrics().rooms, 1);

    experiment.shutdown().await;
    let closed = until(&mut guest_rx, |value| value["type"] == "RoomClosed").await;
    assert_eq!(payload(&closed)["reason"], "server_shutdown");
    let stopped = experiment.metrics();
    assert_eq!(stopped.scenario, "duplicate_request");
    assert_eq!(stopped.experiment_run_id, Some(run));
    assert_eq!(stopped.rooms, 0);
    assert_eq!(stopped.bindings, 0);
    assert_eq!(stopped.cache_entries, 0);
    assert_eq!(stopped.ai_tasks, 0);

    normal.shutdown().await;
    let stop = until(&mut alpha_rx, |value| value["type"] == "RoomClosed").await;
    assert_eq!(payload(&stop)["reason"], "server_shutdown");
    let stopped_normal = normal.metrics();
    assert_eq!(stopped_normal.rooms, 0);
    assert_eq!(stopped_normal.bindings, 0);
    assert_eq!(stopped_normal.cache_entries, 0);
    assert_eq!(stopped_normal.cleaned, normal_metrics.cleaned);
}
