//! B-19 chat end-to-end driver: two real WebTransport clients on `/game-chat`,
//! one real `RoomService`, a loopback QUIC server and the second bidirectional
//! stream carrying the chat-v1 envelopes.
//!
//! Every number printed in `case=...` comes from frames actually observed on a
//! stream or from `RoomService::metrics()`; nothing is inferred from the code.

use anyhow::{Context, Result, ensure};
use rustls::pki_types::{CertificateDer, pem::PemObject};
use serde_json::{Value, json};
use sgl_protocol::Uuid;
use sgl_room::{RoomConfig, RoomService};
use sgl_transport::{CHAT_PATH, ConnectionContext, ORIGIN, Server, frame};
use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::oneshot,
    time::{sleep, timeout},
};
use wtransport::{
    ClientConfig, Connection, Endpoint, RecvStream, SendStream, endpoint::ConnectOptions,
};

/// 4-byte placeholder accepted by the outer opaque check; never decrypted here.
const DATA: &str = "AQIDBA==";
const WAIT: Duration = Duration::from_secs(8);
const SETTLE: Duration = Duration::from_millis(500);

type Client = Endpoint<wtransport::endpoint::endpoint_side::Client>;

// ---------------------------------------------------------------- reporting

fn emit(name: &str, ok: bool, skipped: bool, notes: &[String]) {
    println!(
        "case={}",
        json!({"name": name, "ok": ok, "skipped": skipped, "notes": notes})
    );
}

/// Run one case. A successful future reports its own measured notes; a failure
/// is printed first so the launcher keeps the reason even when the test panics.
async fn phase<T, F>(name: &str, future: F) -> Result<T>
where
    F: Future<Output = Result<(T, Vec<String>)>>,
{
    match future.await {
        Ok((value, notes)) => {
            emit(name, true, false, &notes);
            Ok(value)
        }
        Err(error) => {
            emit(name, false, false, &[format!("{error:#}")]);
            Err(error)
        }
    }
}

// ------------------------------------------------------------- game stream

struct Game {
    connection: Connection,
    tx: SendStream,
    rx: RecvStream,
    ctx: ConnectionContext,
    /// Chat stream opened after the battle started, when the case needs it.
    chat: Option<Chat>,
    /// Last snapshot delivered by any reply or push.
    view: Value,
}

fn endpoint(dir: &Path) -> Result<Client> {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(CertificateDer::from_pem_file(dir.join("ca.pem"))?)?;
    let mut tls = wtransport::tls::client::build_default_tls_config(Arc::new(roots), None);
    tls.enable_early_data = false;
    // 单流接收窗口压到 4 KiB：暂停读取协作流时，服务端的写会在 QUIC 流控上
    // 真正阻塞，传输层写槽位才会被占满（与 sgl-transport 的背压回归同一做法）。
    // 默认 1.25 MiB 窗口下回环读端不读也照样放行，永远造不出第 17 条积压。
    let mut transport = wtransport::quinn::TransportConfig::default();
    transport.stream_receive_window(4096u32.into());
    Ok(Endpoint::client(
        ClientConfig::builder()
            .with_bind_default()
            .with_custom_tls_and_transport(tls, transport)
            .build(),
    )?)
}

impl Game {
    async fn connect(endpoint: &Client, port: u16, version: &str) -> Result<Self> {
        let url = format!("https://localhost:{port}{CHAT_PATH}");
        let connection = endpoint
            .connect(
                ConnectOptions::builder(&url)
                    .add_header("origin", ORIGIN)
                    .build(),
            )
            .await?;
        let (mut tx, mut rx) = connection.open_bi().await?.await?;
        let id = Uuid::new_v4();
        let hello = json!({"protocol_version":1,"type":"Hello","command_id":id,
            "server_instance_id":null,"room_id":null,"battle_id":null,"round":null,
            "payload":{"client_version":version}});
        frame::write(&mut tx, &hello.to_string()).await?;
        let text = frame::read(&mut rx)
            .await?
            .context("chat entry closed before HelloAck")?;
        let ack: Value = serde_json::from_str(&text)?;
        ensure!(
            ack["type"] == "HelloAck",
            "expected HelloAck, got {}",
            ack["type"]
        );
        let ctx = ConnectionContext {
            server_instance_id: serde_json::from_value(ack["server_instance_id"].clone())?,
            connection_id: serde_json::from_value(ack["payload"]["connection_id"].clone())?,
        };
        Ok(Self {
            connection,
            tx,
            rx,
            ctx,
            chat: None,
            view: Value::Null,
        })
    }

    fn command(&self, kind: &str, payload: Value) -> (Uuid, Value) {
        let id = Uuid::new_v4();
        let battle = matches!(kind, "PlayCard" | "EndTurn" | "RestartBattle");
        let round = matches!(kind, "PlayCard" | "EndTurn");
        let pick = |key: &str| self.view.get(key).cloned().unwrap_or(Value::Null);
        let message = json!({
            "protocol_version": 1,
            "command_id": id,
            "server_instance_id": self.ctx.server_instance_id,
            "room_id": pick("room_id"),
            "battle_id": if battle { pick("battle_id") } else { Value::Null },
            "round": if round { pick("round") } else { Value::Null },
            "type": kind,
            "payload": payload,
        });
        (id, message)
    }

    async fn call(&mut self, kind: &str, payload: Value) -> Result<Value> {
        let (id, message) = self.command(kind, payload);
        frame::write(&mut self.tx, &message.to_string()).await?;
        timeout(WAIT, self.expect(kind, id))
            .await
            .with_context(|| format!("{kind} reply timeout"))?
    }

    /// Skip pushes, remember every snapshot, return the matching payload.
    async fn expect(&mut self, kind: &str, id: Uuid) -> Result<Value> {
        let reply = match kind {
            "JoinRoom" => "JoinRoomResult",
            "SyncState" => "StateUpdate",
            _ => "CommandResult",
        };
        loop {
            let text = frame::read(&mut self.rx)
                .await?
                .context("game stream finished")?;
            let message: Value = serde_json::from_str(&text)?;
            if !message["payload"]["snapshot"].is_null() {
                self.view = message["payload"]["snapshot"].clone();
            }
            if message["command_id"] == json!(id) {
                ensure!(
                    message["type"] == reply,
                    "expected {reply}, got {} ({})",
                    message["type"],
                    message["payload"]["code"]
                );
                return Ok(message["payload"].clone());
            }
            ensure!(
                message["command_id"].is_null(),
                "unsolicited reply {}",
                message["type"]
            );
        }
    }

    fn room(&self) -> Result<Uuid> {
        Ok(serde_json::from_value(self.view["room_id"].clone())?)
    }

    fn seat(&self) -> Result<u64> {
        let me = &self.view["viewer_player_id"];
        self.view["players"]
            .as_array()
            .context("players")?
            .iter()
            .find(|player| &player["player_id"] == me)
            .and_then(|player| player["seat"].as_u64())
            .context("own seat")
    }

    fn revision(&self) -> u64 {
        self.view["revision"].as_u64().unwrap_or(0)
    }

    async fn chat_stream(&self) -> Result<Chat> {
        Chat::open(&self.connection).await
    }

    fn chat(&self) -> &Chat {
        self.chat.as_ref().expect("chat stream is open")
    }

    fn chat_mut(&mut self) -> &mut Chat {
        self.chat.as_mut().expect("chat stream is open")
    }
}

// ------------------------------------------------------------- chat stream

/// 慢读开关：`paused` 置位后读任务停在 `frame::read` 之外，不再放行流控窗口。
#[derive(Clone, Default)]
struct Gate {
    paused: Arc<AtomicBool>,
}

impl Gate {
    fn pause(&self) {
        self.paused.store(true, Ordering::SeqCst);
    }

    fn resume(&self) {
        self.paused.store(false, Ordering::SeqCst);
    }
}

struct Chat {
    tx: SendStream,
    frames: Arc<Mutex<Vec<Value>>>,
    gate: Gate,
}

impl Chat {
    async fn open(connection: &Connection) -> Result<Self> {
        let (tx, mut rx) = connection.open_bi().await?.await?;
        let frames: Arc<Mutex<Vec<Value>>> = Arc::default();
        let gate = Gate::default();
        let sink = frames.clone();
        let gate_read = gate.clone();
        tokio::spawn(async move {
            loop {
                while gate_read.paused.load(Ordering::SeqCst) {
                    sleep(Duration::from_millis(2)).await;
                }
                match frame::read(&mut rx).await {
                    Ok(Some(text)) => {
                        let Ok(value) = serde_json::from_str::<Value>(&text) else {
                            break;
                        };
                        sink.lock().unwrap().push(value);
                    }
                    _ => break,
                }
            }
        });
        Ok(Self { tx, frames, gate })
    }

    async fn write(&mut self, value: &Value) -> Result<()> {
        frame::write(&mut self.tx, &value.to_string()).await?;
        Ok(())
    }

    fn frames(&self) -> Vec<Value> {
        self.frames.lock().unwrap().clone()
    }

    fn count(&self, pred: impl Fn(&Value) -> bool) -> usize {
        self.frames().iter().filter(|value| pred(value)).count()
    }

    fn first(&self, pred: impl Fn(&Value) -> bool) -> Option<usize> {
        self.frames().iter().position(|value| pred(value))
    }

    async fn finish(&mut self) -> Result<()> {
        self.tx.finish().await?;
        Ok(())
    }
}

fn describe(frames: &[Value]) -> String {
    frames
        .iter()
        .map(|frame| match frame["kind"].as_str().unwrap_or("?") {
            "handshake" => format!(
                "handshake/{}/{}",
                frame["direction"].as_str().unwrap_or("?"),
                frame["step"]
            ),
            "record" => format!(
                "record/{}/{}",
                frame["direction"].as_str().unwrap_or("?"),
                frame["seq"]
            ),
            "relay" => format!(
                "relay/{}/{}/{}",
                frame["direction"].as_str().unwrap_or("?"),
                frame["seq"],
                frame["status"].as_str().unwrap_or("?")
            ),
            "bound" => format!("bound/{}", frame["role"].as_str().unwrap_or("?")),
            "close" => format!("close/{}", frame["reason"].as_str().unwrap_or("?")),
            "reject" => format!("reject/{}", frame["reason"].as_str().unwrap_or("?")),
            other => other.to_string(),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

async fn until(what: &str, chat: &Chat, want: usize, pred: impl Fn(&Value) -> bool) -> Result<()> {
    let outcome = timeout(WAIT, async {
        loop {
            if chat.count(&pred) >= want {
                return;
            }
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    outcome.with_context(|| format!("{what}: wanted {want}, saw [{}]", describe(&chat.frames())))
}

fn open_frame() -> Value {
    json!({"v":1,"kind":"open","purpose":"tactics"})
}

fn handshake(direction: &str, step: u32) -> Value {
    handshake_at(1, direction, step)
}

fn handshake_at(generation: u32, direction: &str, step: u32) -> Value {
    json!({"v":1,"kind":"handshake","generation":generation,"direction":direction,"step":step,"data":DATA})
}

fn record(generation: u32, direction: &str, seq: u32) -> Value {
    json!({"v":1,"kind":"record","generation":generation,"direction":direction,"seq":seq,"data":DATA})
}

/// 大载荷记录：单帧约 3 KiB，两帧就能把 4 KiB 的流控窗口耗尽，
/// 让「对端不读」真正变成服务端写不出去，而不是只进 QUIC 发送缓冲就释放。
fn record_large(generation: u32, direction: &str, seq: u32) -> Value {
    json!({"v":1,"kind":"record","generation":generation,"direction":direction,"seq":seq,
        "data":"A".repeat(3000)})
}

fn is_handshake(frame: &Value, direction: &str, step: u64) -> bool {
    is_handshake_at(frame, 1, direction, step)
}

fn is_handshake_at(frame: &Value, generation: u64, direction: &str, step: u64) -> bool {
    frame["kind"] == "handshake"
        && frame["generation"] == generation
        && frame["direction"] == direction
        && frame["step"] == step
}

fn is_relay(frame: &Value, direction: &str, seq: u64, status: &str) -> bool {
    frame["kind"] == "relay"
        && frame["generation"] == 1
        && frame["direction"] == direction
        && frame["seq"] == seq
        && frame["status"] == status
}

fn is_kind(frame: &Value, kind: &str) -> bool {
    frame["kind"] == kind
}

fn forwarded(frames: &[Value], direction: &str) -> Vec<u64> {
    frames
        .iter()
        .filter(|frame| frame["kind"] == "record" && frame["direction"] == direction)
        .filter_map(|frame| frame["seq"].as_u64())
        .collect()
}

fn cost(definition: &str) -> i32 {
    match definition {
        "spark_strike" | "iron_guard" | "field_mend" => 1,
        "heavy_pulse" => 2,
        _ => 99,
    }
}

/// Pick the cheapest card the viewer can still pay for and build the target.
fn play(game: &Game) -> Result<Value> {
    let me = &game.view["viewer_player_id"];
    let energy = game.view["players"]
        .as_array()
        .context("players")?
        .iter()
        .find(|player| &player["player_id"] == me)
        .and_then(|player| player["energy"].as_i64())
        .context("own energy")?;
    let hand = game.view["self_hand"].as_array().context("self hand")?;
    let card = hand
        .iter()
        .filter(|card| {
            card["definition_id"]
                .as_str()
                .is_some_and(|name| cost(name) <= energy as i32)
        })
        .min_by_key(|card| {
            card["definition_id"]
                .as_str()
                .map_or(99, cost)
        })
        .context("no affordable card")?;
    let attack = matches!(
        card["definition_id"].as_str(),
        Some("spark_strike" | "heavy_pulse")
    );
    let target = if attack {
        json!({"kind":"enemy","entity_id": game.view["enemy"]["entity_id"]})
    } else {
        json!({"kind":"self","entity_id": me})
    };
    Ok(json!({"card_instance_id": card["card_instance_id"], "target": target}))
}

fn assert_applied(result: &Value, revision: u64) -> Result<()> {
    ensure!(
        result["status"] == "applied",
        "play rejected: {} / {}",
        result["status"],
        result["code"]
    );
    ensure!(
        result["snapshot"]["revision"] == revision,
        "revision {} != {revision}",
        result["snapshot"]["revision"]
    );
    Ok(())
}

// ------------------------------------------------------------------- cases

async fn run(endpoint: &Client, port: u16, service: &RoomService) -> Result<()> {
    let (mut a, mut b, decided0) = phase("two_clients_meet_in_one_room_player_phase", async {
        let mut a = Game::connect(endpoint, port, "b19-chat-a").await?;
        let mut b = Game::connect(endpoint, port, "b19-chat-b").await?;
        ensure!(
            a.ctx.connection_id != b.ctx.connection_id,
            "both clients share one connection id"
        );
        ensure!(
            a.ctx.server_instance_id == b.ctx.server_instance_id,
            "clients hit different server instances"
        );
        let created = a
            .call(
                "JoinRoom",
                json!({"mode":"create","display_name":"b19-a","target_room_id":null,
                    "experiment_run_id":null}),
            )
            .await?;
        ensure!(
            created["status"] == "applied",
            "create rejected: {}",
            created["code"]
        );
        let room = a.room()?;
        let joined = b
            .call(
                "JoinRoom",
                json!({"mode":"join","display_name":"b19-b","target_room_id":room,
                    "experiment_run_id":null}),
            )
            .await?;
        ensure!(
            joined["status"] == "applied",
            "join rejected: {}",
            joined["code"]
        );
        ensure!(b.room()? == room, "different room");
        for (who, client) in [("a", &mut a), ("b", &mut b)] {
            let generation = client.view["lobby_generation"].as_u64().context("lobby")?;
            let reply = client
                .call(
                    "SetReady",
                    json!({"ready":true,"lobby_generation":generation}),
                )
                .await?;
            ensure!(
                reply["status"] == "applied",
                "{who} ready rejected: {}",
                reply["code"]
            );
        }
        let generation = a.view["lobby_generation"].as_u64().context("lobby")?;
        let started = a
            .call("StartBattle", json!({"lobby_generation":generation}))
            .await?;
        ensure!(
            started["status"] == "applied",
            "start rejected: {}",
            started["code"]
        );
        // The responder never read its pushes; a sync is the cheapest way to a
        // trustworthy view. It does not enter the adjudication path.
        let synced = b.call("SyncState", json!({})).await?;
        ensure!(synced["reason"] == "sync", "unexpected sync reply");
        for (who, client) in [("a", &a), ("b", &b)] {
            ensure!(
                client.view["phase"] == "PlayerPhase",
                "{who} phase {}",
                client.view["phase"]
            );
            ensure!(client.view["round"] == 1, "{who} round");
        }
        let (seat_a, seat_b) = (a.seat()?, b.seat()?);
        ensure!(
            seat_a != seat_b && seat_a <= 2 && seat_b <= 2,
            "seats {seat_a}/{seat_b}"
        );
        let decided = service.metrics().decided;
        let notes = vec![
            format!(
                "连接=2 server_instance 一致、connection_id 不同（{} 对 {}）",
                a.ctx.connection_id, b.ctx.connection_id
            ),
            format!("room={room} phase=PlayerPhase round=1 revision={}", a.revision()),
            format!("座位: 客户端A={seat_a} 客户端B={seat_b}"),
            format!("decided(baseline)={decided}"),
        ];
        Ok(((a, b, decided), notes))
    })
    .await?;

    let (mut init, mut resp, decided0) = phase("open_bound_generation_and_seats", async {
        let (mut ca, mut cb) = (a.chat_stream().await?, b.chat_stream().await?);
        // The first frame on the second stream must be the open intent.
        if a.seat()? == 1 {
            ca.write(&open_frame()).await?;
            cb.write(&open_frame()).await?;
        } else {
            cb.write(&open_frame()).await?;
            ca.write(&open_frame()).await?;
        }
        until("bound on A", &ca, 1, |frame| is_kind(frame, "bound")).await?;
        until("bound on B", &cb, 1, |frame| is_kind(frame, "bound")).await?;
        for (who, chat) in [("A", &ca), ("B", &cb)] {
            let frames = chat.frames();
            ensure!(
                frames.first().is_some_and(|frame| is_kind(frame, "bound")),
                "{who} first chat frame is not bound: [{}]",
                describe(&frames)
            );
            ensure!(
                chat.count(|frame| is_kind(frame, "bound")) == 1,
                "{who} saw extra bound frames"
            );
            ensure!(
                chat.count(|frame| is_kind(frame, "reject")) == 0,
                "{who} saw reject"
            );
        }
        let (first_a, first_b) = (ca.frames()[0].clone(), cb.frames()[0].clone());
        ensure!(
            first_a["generation"] == 1 && first_b["generation"] == 1,
            "generation"
        );
        let role_a = first_a["role"].as_str().unwrap_or("?");
        let role_b = first_b["role"].as_str().unwrap_or("?");
        let (seat_a, seat_b) = (a.seat()?, b.seat()?);
        ensure!(
            role_a == if seat_a == 1 { "initiator" } else { "responder" },
            "A role {role_a} does not match seat {seat_a}"
        );
        ensure!(
            role_b == if seat_b == 1 { "initiator" } else { "responder" },
            "B role {role_b} does not match seat {seat_b}"
        );
        ensure!(role_a != role_b, "both seats bound to {role_a}");
        a.chat = Some(ca);
        b.chat = Some(cb);
        let notes = vec![
            "两端首帧均为 {\"v\":1,\"kind\":\"open\",\"purpose\":\"tactics\"}".to_string(),
            format!("A bound generation=1 role={role_a} seat={seat_a}；B bound generation=1 role={role_b} seat={seat_b}"),
            "每端 bound=1、reject=0，且 bound 是该流收到的第一帧".to_string(),
        ];
        Ok(((a, b, decided0), notes))
    })
    .await?;

    if resp.seat()? != 2 {
        std::mem::swap(&mut init, &mut resp);
    }

    phase("handshake_1_2_1_forwarded_once_without_relay", async {
        let initiator = init.chat_mut();
        initiator.write(&handshake("i2r", 1)).await?;
        until("responder step 1", resp.chat(), 1, |frame| {
            is_handshake(frame, "i2r", 1)
        })
        .await?;
        let responder = resp.chat_mut();
        responder.write(&handshake("r2i", 2)).await?;
        until("initiator step 2", init.chat(), 1, |frame| {
            is_handshake(frame, "r2i", 2)
        })
        .await?;
        let initiator = init.chat_mut();
        initiator.write(&handshake("i2r", 3)).await?;
        until("responder step 3", resp.chat(), 1, |frame| {
            is_handshake(frame, "i2r", 3)
        })
        .await?;
        // Nothing else may appear while only control frames flow.
        let mut notes = Vec::new();
        for (who, chat) in [("A", init.chat()), ("B", resp.chat())] {
            let frames = chat.frames();
            ensure!(
                chat.count(|frame| is_kind(frame, "relay")) == 0,
                "{who} saw relay during handshake: [{}]",
                describe(&frames)
            );
            ensure!(
                chat.count(|frame| is_kind(frame, "close")) == 0
                    && chat.count(|frame| is_kind(frame, "reject")) == 0,
                "{who} saw close/reject during handshake: [{}]",
                describe(&frames)
            );
            notes.push(format!(
                "{who}: handshake 收到 {} 条、relay=0、close=0",
                chat.count(|frame| is_kind(frame, "handshake"))
            ));
        }
        let init_frames = init.chat().frames();
        let resp_frames = resp.chat().frames();
        ensure!(
            init_frames.iter().filter(|frame| is_handshake(frame, "r2i", 2)).count() == 1
                && resp_frames
                    .iter()
                    .filter(|frame| is_handshake(frame, "i2r", 1))
                    .count()
                    == 1
                && resp_frames
                    .iter()
                    .filter(|frame| is_handshake(frame, "i2r", 3))
                    .count()
                    == 1,
            "handshake steps not forwarded exactly once"
        );
        notes.insert(
            0,
            "1(i2r)→应答方 1 条；2(r2i)→发起方 1 条；3(i2r)→应答方 1 条，各被转发一次"
                .to_string(),
        );
        Ok(((), notes))
    })
    .await?;

    phase("records_forwarded_with_exactly_one_queued_and_one_written", async {
        for seq in 1..=3 {
            init.chat_mut().write(&record(1, "i2r", seq)).await?;
        }
        until("responder i2r 1..3", resp.chat(), 3, |frame| {
            frame["kind"] == "record" && frame["direction"] == "i2r"
        })
        .await?;
        for seq in 1..=2 {
            resp.chat_mut().write(&record(1, "r2i", seq)).await?;
        }
        until("initiator r2i 1..2", init.chat(), 2, |frame| {
            frame["kind"] == "record" && frame["direction"] == "r2i"
        })
        .await?;
        for (dir, seq) in [("i2r", 1), ("i2r", 2), ("i2r", 3)] {
            until(
                "initiator queued",
                init.chat(),
                1,
                |frame| is_relay(frame, dir, seq, "queued"),
            )
            .await?;
            until(
                "initiator written",
                init.chat(),
                1,
                |frame| is_relay(frame, dir, seq, "written"),
            )
            .await?;
        }
        for (dir, seq) in [("r2i", 1), ("r2i", 2)] {
            until(
                "responder queued",
                resp.chat(),
                1,
                |frame| is_relay(frame, dir, seq, "queued"),
            )
            .await?;
            until(
                "responder written",
                resp.chat(),
                1,
                |frame| is_relay(frame, dir, seq, "written"),
            )
            .await?;
        }
        let init_frames = init.chat().frames();
        let resp_frames = resp.chat().frames();
        // Order of forwarded records on the receiving side.
        ensure!(
            forwarded(&resp_frames, "i2r") == vec![1, 2, 3],
            "i2r order {:?}",
            forwarded(&resp_frames, "i2r")
        );
        ensure!(
            forwarded(&init_frames, "r2i") == vec![1, 2],
            "r2i order {:?}",
            forwarded(&init_frames, "r2i")
        );
        // Exactly one queued and one written per record, written never first.
        for (dir, seq) in [("i2r", 1), ("i2r", 2), ("i2r", 3)] {
            let queued = init_frames
                .iter()
                .filter(|frame| is_relay(frame, dir, seq, "queued"))
                .count();
            let written = init_frames
                .iter()
                .filter(|frame| is_relay(frame, dir, seq, "written"))
                .count();
            ensure!(
                queued == 1 && written == 1,
                "{dir}#{seq}: queued={queued} written={written}"
            );
            let q = init.chat().first(|frame| is_relay(frame, dir, seq, "queued"));
            let w = init.chat().first(|frame| is_relay(frame, dir, seq, "written"));
            ensure!(
                q.is_some() && w.is_some() && q < w,
                "{dir}#{seq}: written before queued"
            );
        }
        for (dir, seq) in [("r2i", 1), ("r2i", 2)] {
            let queued = resp_frames
                .iter()
                .filter(|frame| is_relay(frame, dir, seq, "queued"))
                .count();
            let written = resp_frames
                .iter()
                .filter(|frame| is_relay(frame, dir, seq, "written"))
                .count();
            ensure!(
                queued == 1 && written == 1,
                "{dir}#{seq}: queued={queued} written={written}"
            );
            let q = resp.chat().first(|frame| is_relay(frame, dir, seq, "queued"));
            let w = resp.chat().first(|frame| is_relay(frame, dir, seq, "written"));
            ensure!(
                q.is_some() && w.is_some() && q < w,
                "{dir}#{seq}: written before queued"
            );
        }
        // No relay beyond the two receipts per record.
        ensure!(
            init_frames
                .iter()
                .filter(|frame| is_kind(frame, "relay"))
                .count()
                == 6,
            "initiator relay count differs: [{}]",
            describe(&init_frames)
        );
        ensure!(
            resp_frames
                .iter()
                .filter(|frame| is_kind(frame, "relay"))
                .count()
                == 4,
            "responder relay count differs: [{}]",
            describe(&resp_frames)
        );
        let notes = vec![
            format!(
                "i2r: 发起方 relay queued=3 written=3（每条记录各 1 次），应答方收到转发 record {:?}",
                forwarded(&resp_frames, "i2r")
            ),
            format!(
                "r2i: 应答方 relay queued=2 written=2，发起方收到转发 record {:?}",
                forwarded(&init_frames, "r2i")
            ),
            "written 位置均晚于同 seq 的 queued；relay 总数精确为 6/4，无多余回执"
                .to_string(),
        ];
        Ok(((), notes))
    })
    .await?;

    let (decided_after_play, play_revision) = phase(
        "game_command_during_chat_is_applied_without_chat_budget",
        async {
            let before = service.metrics().decided;
            ensure!(
                before == decided0,
                "chat traffic changed decided: {decided0} -> {before}"
            );
            let revision = resp.revision();
            let payload = play(&resp)?;
            let result = resp.call("PlayCard", payload).await?;
            assert_applied(&result, revision + 1)?;
            let after = service.metrics().decided;
            ensure!(
                after == before + 1,
                "decided {before} -> {after}"
            );
            ensure!(
                resp.view["phase"] == "PlayerPhase",
                "battle left PlayerPhase: {}",
                resp.view["phase"]
            );
            let notes = vec![
                format!("聊天期间 decided 仍为 {before}（聊天不进裁决路径）"),
                format!("PlayCard applied：REV {} -> {}，decided {before} -> {after}", revision, revision + 1),
                format!("聊天会话仍在：A close={} reject={}，B close={} reject={}",
                    init.chat().count(|frame| is_kind(frame, "close")),
                    init.chat().count(|frame| is_kind(frame, "reject")),
                    resp.chat().count(|frame| is_kind(frame, "close")),
                    resp.chat().count(|frame| is_kind(frame, "reject"))),
            ];
            Ok(((after, revision + 1), notes))
        },
    )
    .await?;

    phase("duplicate_and_stale_records_are_dropped_silently", async {
        let forwarded_before = resp.chat().count(|frame| is_kind(frame, "record"));
        let relay_before = init.chat().count(|frame| is_kind(frame, "relay"));
        let close_before = resp.chat().count(|frame| is_kind(frame, "close"))
            + init.chat().count(|frame| is_kind(frame, "close"));
        // Same seq twice: dropped, no forward, no receipt.
        init.chat_mut().write(&record(1, "i2r", 3)).await?;
        // Old generation: dropped before any state change.
        init.chat_mut().write(&record(6, "i2r", 4)).await?;
        sleep(SETTLE).await;
        ensure!(
            resp.chat().count(|frame| is_kind(frame, "record")) == forwarded_before,
            "duplicate/stale produced a forward: [{}]",
            describe(&resp.chat().frames())
        );
        ensure!(
            init.chat().count(|frame| is_kind(frame, "relay")) == relay_before,
            "duplicate/stale produced a relay: [{}]",
            describe(&init.chat().frames())
        );
        let close_after = resp.chat().count(|frame| is_kind(frame, "close"))
            + init.chat().count(|frame| is_kind(frame, "close"));
        ensure!(
            close_after == close_before,
            "duplicate/stale ended the session"
        );
        // The session still accepts the next in-order record.
        init.chat_mut().write(&record(1, "i2r", 4)).await?;
        until(
            "responder i2r#4",
            resp.chat(),
            1,
            |frame| frame["kind"] == "record" && frame["direction"] == "i2r" && frame["seq"] == 4,
        )
        .await?;
        until(
            "initiator i2r#4 queued",
            init.chat(),
            1,
            |frame| is_relay(frame, "i2r", 4, "queued"),
        )
        .await?;
        until(
            "initiator i2r#4 written",
            init.chat(),
            1,
            |frame| is_relay(frame, "i2r", 4, "written"),
        )
        .await?;
        let notes = vec![
            format!(
                "重复 seq=3 再发一次：转发 +0、relay +0（仍为 {forwarded_before}/{relay_before}），close +0"
            ),
            "旧代次 generation=6 seq=4：静默丢弃，转发 +0、relay +0、close +0".to_string(),
            format!(
                "随后同代次 seq=4 正常转发：应答方收到记录 {:?}，发起方 queued=1 written=1",
                forwarded(&resp.chat().frames(), "i2r")
            ),
        ];
        Ok(((), notes))
    })
    .await?;

    phase("chat_stream_close_ends_generation_and_reopens", async {
        let mut notes = Vec::new();
        let closed_before = service.metrics().chat_closed;

        // (a) 发起方在传输层结束自己的第二条流：房间层据此结束本代。
        let mut gone = init.chat.take().context("initiator chat")?;
        gone.finish().await?;
        until("responder close", resp.chat(), 1, |frame| is_kind(frame, "close")).await?;
        let close = resp
            .chat()
            .frames()
            .into_iter()
            .find(|frame| is_kind(frame, "close"))
            .context("responder close frame")?;
        ensure!(
            close["generation"] == 1 && close["reason"] == "ENDED",
            "unexpected close {close}"
        );
        ensure!(
            resp.chat().count(|frame| is_kind(frame, "close")) == 1,
            "close not delivered exactly once: [{}]",
            describe(&resp.chat().frames())
        );
        ensure!(
            gone.count(|frame| is_kind(frame, "close")) == 0,
            "已封口的端点不该再收到帧：[{}]",
            describe(&gone.frames())
        );
        sleep(SETTLE).await;
        let metrics = service.metrics();
        ensure!(
            metrics.chat_closed == closed_before + 1,
            "chat_closed {} -> {}",
            closed_before,
            metrics.chat_closed
        );
        ensure!(
            metrics.chat_active == 0,
            "旧代没有清零：active={}",
            metrics.chat_active
        );
        notes.push(
            "发起方关闭第二条流后：应答方恰好收到 1 条 close(generation=1, reason=ENDED)，已封口端点 0 帧，旧代清零（active=0）"
                .to_string(),
        );

        // (b) 换流重开：两端都在新流上重新 open，分配更大的代次并重新握手。
        // 终帧写完后传输层会封口旧流（对端写端被 STOP_SENDING），所以两端都要换新流。
        init.chat = Some(init.chat_stream().await?);
        resp.chat = Some(resp.chat_stream().await?);
        init.chat_mut().write(&open_frame()).await?;
        resp.chat_mut().write(&open_frame()).await?;
        until("initiator rebind", init.chat(), 1, |frame| {
            is_kind(frame, "bound") && frame["generation"] == 2
        })
        .await?;
        until("responder rebind", resp.chat(), 1, |frame| {
            is_kind(frame, "bound") && frame["generation"] == 2
        })
        .await?;
        init.chat_mut().write(&handshake_at(2, "i2r", 1)).await?;
        until("responder step 1", resp.chat(), 1, |frame| {
            is_handshake_at(frame, 2, "i2r", 1)
        })
        .await?;
        resp.chat_mut().write(&handshake_at(2, "r2i", 2)).await?;
        until("initiator step 2", init.chat(), 1, |frame| {
            is_handshake_at(frame, 2, "r2i", 2)
        })
        .await?;
        init.chat_mut().write(&handshake_at(2, "i2r", 3)).await?;
        until("responder step 3", resp.chat(), 1, |frame| {
            is_handshake_at(frame, 2, "i2r", 3)
        })
        .await?;
        init.chat_mut().write(&record(2, "i2r", 1)).await?;
        until("responder generation 2 record", resp.chat(), 1, |frame| {
            frame["kind"] == "record" && frame["generation"] == 2 && frame["seq"] == 1
        })
        .await?;
        until("initiator generation 2 written", init.chat(), 1, |frame| {
            frame["kind"] == "relay"
                && frame["generation"] == 2
                && frame["seq"] == 1
                && frame["status"] == "written"
        })
        .await?;
        let metrics = service.metrics();
        ensure!(
            metrics.chat_active == 1,
            "重开后会话应为 1，实为 {}",
            metrics.chat_active
        );
        notes.push(
            "两端重新 open：分配 generation=2，bound 到各自新流，握手 1→2→1 各转发一次，记录 seq=1 在新代上转发并回 written"
                .to_string(),
        );

        // (c) 换流不影响游戏：状态、版本与裁决照常推进。
        let synced = resp.call("SyncState", json!({})).await?;
        ensure!(synced["reason"] == "sync", "sync");
        ensure!(
            resp.view["phase"] == "PlayerPhase",
            "room phase {}",
            resp.view["phase"]
        );
        ensure!(
            resp.revision() == play_revision,
            "换流把版本推动了：{} != {play_revision}",
            resp.revision()
        );
        let revision = resp.revision();
        let payload = play(&resp)?;
        let result = resp.call("PlayCard", payload).await?;
        assert_applied(&result, revision + 1)?;
        let decided = service.metrics().decided;
        ensure!(
            decided == decided_after_play + 1,
            "decided {decided_after_play} -> {decided}"
        );
        notes.push(format!(
            "换流后房间仍在：phase=PlayerPhase revision {revision} -> {}，对端出牌 applied，decided {decided_after_play} -> {decided}",
            revision + 1
        ));
        notes.push(format!(
            "metrics: chat_closed={} chat_active={} rooms={}",
            metrics.chat_closed, metrics.chat_active, metrics.rooms
        ));
        Ok(((), notes))
    })
    .await?;

    // 第 17 条积压：应答方暂停读取，接收窗口耗尽后服务端写不出去，
    // 房间每方向 16 个待写配额被占满，下一条记录只能收到 reject{LIMIT}。
    phase("backpressure_limit_reject", async {
        let closed_before = service.metrics().chat_closed;
        let revision_before = resp.revision();
        let decided_before = service.metrics().decided;
        // 先读掉上一步留给发起方的游戏推送：单流窗口只有 4 KiB，未读的推送会把
        // 游戏流写口占满，几秒不读就会写超时断连——那是窗口造成的问题，与聊天无关。
        init.call("SyncState", json!({})).await?;
        resp.chat().gate.pause();

        // 滚动窗口是 5 条/1000ms，灌帧间隔放到 260ms 才只会撞队列上限而不会撞限速。
        let mut seq = 2_u32;
        let mut limit = false;
        let mut last_sent = 0_u32;
        for _ in 0..40 {
            if init
                .chat_mut()
                .write(&record_large(2, "i2r", seq))
                .await
                .is_err()
            {
                break;
            }
            last_sent = seq;
            seq += 1;
            sleep(Duration::from_millis(260)).await;
            if init.chat().count(|frame| is_kind(frame, "close")) > 0 {
                limit = true;
                break;
            }
        }
        ensure!(
            limit,
            "灌到 seq={last_sent} 仍未结束本代：[{}]",
            describe(&init.chat().frames())
        );
        let close = init
            .chat()
            .frames()
            .into_iter()
            .find(|frame| is_kind(frame, "close"))
            .context("close frame")?;
        ensure!(
            close["generation"] == 2 && close["reason"] == "LIMIT",
            "结束原因不是 generation=2/LIMIT：{close}"
        );
        // is_relay 只认第一代，这里换成同一套字段但锁 generation=2。
        let relay = |frame: &Value, seq: u32, status: &str| {
            frame["kind"] == "relay"
                && frame["generation"] == 2
                && frame["direction"] == "i2r"
                && frame["seq"] == seq
                && frame["status"] == status
        };
        // 真正进了待写队列的最后一帧：被上限挡下的那条既不转发也不回执。
        let pending = (2..=last_sent)
            .filter(|seq| init.chat().count(|frame| relay(frame, *seq, "queued")) == 1)
            .next_back()
            .context("没有任何 queued 回执")?;
        // 限速是 5 条/1000ms，若撞的是限速，最多积压到 seq≈6；
        // 只有真填满 16 个待写配额才会推到这个序号。
        ensure!(
            pending >= 16,
            "只积压到 seq={pending}，判定为限速而非待写配额上限：[{}]",
            describe(&init.chat().frames())
        );
        ensure!(
            init.chat().count(|frame| is_kind(frame, "close")) == 1,
            "close 不止 1 条：[{}]",
            describe(&init.chat().frames())
        );
        // 暂停期间积压帧只有 queued、没有 written：未送达的帧不谎报成已写。
        ensure!(
            init.chat().count(|frame| relay(frame, pending, "queued")) == 1,
            "积压的 seq={pending} 应有且只有 1 次 queued"
        );
        ensure!(
            init.chat().count(|frame| relay(frame, pending, "written")) == 0,
            "暂停读取时 seq={pending} 不该写出"
        );
        ensure!(
            pending < last_sent,
            "上限之后没有可比的积压帧（last_sent={last_sent}）"
        );
        ensure!(
            init.chat().count(|frame| relay(frame, last_sent, "queued")) == 0,
            "被挡下的 seq={last_sent} 不该有 queued 回执"
        );
        let delivered = forwarded(&resp.chat().frames(), "i2r").len();
        ensure!(
            delivered < pending as usize,
            "暂停期间对端不该收到全部 {delivered} 条"
        );
        let mut notes = vec![
            format!(
                "暂停应答方读取后灌到 seq={last_sent}：16 个待写配额占满，本代以 close{{generation=2,reason=LIMIT}} 收尾；被挡下的 seq={last_sent} 零转发、零回执"
            ),
            format!("暂停期间对端只收到 {delivered} 条（窗口满后积压在服务端，不丢）"),
        ];

        // 恢复读取：积压帧按序补写，随后收到同代 close{LIMIT}，代次收尾。
        resp.chat().gate.resume();
        until("responder 积压补写", resp.chat(), pending as usize, |frame| {
            frame["kind"] == "record" && frame["direction"] == "i2r"
        })
        .await?;
        let got = forwarded(&resp.chat().frames(), "i2r");
        ensure!(
            got == (1..=pending as u64).collect::<Vec<_>>(),
            "恢复后对端应无缺口收到 1..={pending}，实为 {got:?}"
        );
        until("responder close LIMIT", resp.chat(), 1, |frame| {
            is_kind(frame, "close") && frame["reason"] == "LIMIT"
        })
        .await?;
        sleep(SETTLE).await;
        let metrics = service.metrics();
        ensure!(
            metrics.chat_active == 0,
            "LIMIT 后会话未收尾：active={}",
            metrics.chat_active
        );
        ensure!(
            metrics.chat_closed == closed_before + 1,
            "chat_closed {} -> {}",
            closed_before,
            metrics.chat_closed
        );
        notes.push(format!(
            "恢复读取后无缺口收到 1..={pending}，并收到 close{{generation=2,reason=LIMIT}}，chat_active=0、chat_closed {closed_before} -> {}",
            metrics.chat_closed
        ));

        // 聊天撞上限不影响游戏：连接与对局都还在。
        let synced = init.call("SyncState", json!({})).await?;
        ensure!(synced["reason"] == "sync", "sync");
        ensure!(
            init.view["phase"] == "PlayerPhase",
            "room phase {}",
            init.view["phase"]
        );
        ensure!(
            init.revision() == revision_before,
            "背压把版本推动了：{revision_before} -> {}",
            init.revision()
        );
        let decided = service.metrics().decided;
        ensure!(
            decided == decided_before,
            "聊天撞上限进了裁决路径：{decided_before} -> {decided}"
        );
        notes.push(
            "背压期间与收尾后游戏仍可同步：phase=PlayerPhase、revision 未动、decided 未动"
                .to_string(),
        );
        Ok(((), notes))
    })
    .await?;

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn chat_e2e() -> Result<()> {
    let certs = std::env::var("B19_CERTS")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(r"d:\Users\许恒\Desktop\resource\AAECNU\密码学\project\codex-cryp-project\local-data\certs\quic"));
    ensure!(
        certs.join("ca.pem").exists() && certs.join("server.pem").exists(),
        "missing QUIC certificates in {}",
        certs.display()
    );
    let server = Server::bind(0, &certs, Duration::from_secs(30))?;
    let port = server.port();
    let service = RoomService::spawn(RoomConfig::default());
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(server.serve(service.clone(), async {
        stopped.await?;
        Ok(())
    }));
    let client = endpoint(&certs)?;
    let result = run(&client, port, &service).await;
    let _ = stop.send(());
    let _ = timeout(Duration::from_secs(5), task).await;
    let _ = timeout(Duration::from_secs(3), service.shutdown()).await;
    result
}
