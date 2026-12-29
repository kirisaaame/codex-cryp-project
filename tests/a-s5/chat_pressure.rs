//! Real loopback flow control on a wired #19 checkout. No application plaintext.
use super::*;
use rustls::pki_types::{CertificateDer, pem::PemObject};
use sgl_transport::{CHAT_PATH, ORIGIN, frame};
use wtransport::{
    ClientConfig, Connection, Endpoint, RecvStream, SendStream, endpoint::ConnectOptions, quinn,
};

struct Stream(SendStream, RecvStream);

impl Stream {
    async fn open(c: &Connection) -> Result<Self> {
        let (tx, rx) = c.open_bi().await?.await?;
        Ok(Self(tx, rx))
    }
    async fn send(&mut self, msg: Value) -> Result<()> {
        frame::write(&mut self.0, &msg.to_string()).await?;
        Ok(())
    }
    async fn next(&mut self) -> Result<Value> {
        let text = timeout(Duration::from_secs(4), frame::read(&mut self.1))
            .await??
            .context("unexpected FIN")?;
        Ok(serde_json::from_str(&text)?)
    }
    async fn receipt(&mut self, seq: u32, status: &str) -> Result<()> {
        let x = self.next().await?;
        ensure!(
            x["kind"] == "relay"
                && x["seq"] == seq
                && x["status"] == status
                && x["direction"] == "i2r"
                && x["generation"] == 1,
            "missing {status} for {seq}"
        );
        println!("a_relay={status} {seq}");
        Ok(())
    }
    async fn record(&mut self, seq: u32) -> Result<()> {
        // A large placeholder, within the 4096-byte body cap. Only one fits the receive window.
        let data = if seq == 1 {
            "AQIDBA==".to_string()
        } else {
            "A".repeat(3000)
        };
        self.send(
            json!({"v":1,"kind":"record","generation":1,"direction":"i2r","seq":seq,"data":data}),
        )
        .await
    }
    async fn limit(&mut self) -> Result<()> {
        let x = self.next().await?;
        ensure!(
            x["kind"] == "close" && x["generation"] == 1 && x["reason"] == "LIMIT",
            "expected LIMIT"
        );
        ensure!(
            timeout(Duration::from_secs(3), frame::read(&mut self.1))
                .await??
                .is_none(),
            "extra frame after LIMIT"
        );
        Ok(())
    }
}

struct Player {
    conn: Connection,
    game: Stream,
    server: Value,
    room: Value,
    revision: Value,
    snapshot: Value,
}
impl Player {
    async fn rpc(&mut self, kind: &str, payload: Value) -> Result<Value> {
        let id = Uuid::new_v4();
        let mut msg = json!({
            "protocol_version":1, "command_id":id, "type":kind, "room_id":self.room,
            "server_instance_id":self.server, "round":null, "battle_id":null, "payload":payload
        });
        if kind == "PlayCard" {
            msg["battle_id"] = self.snapshot["battle_id"].clone();
            msg["round"] = self.snapshot["round"].clone();
        }
        self.game.send(msg).await?;
        loop {
            let reply = self.game.next().await?;
            if reply["command_id"] == json!(id) {
                return Ok(reply);
            }
            ensure!(
                reply["command_id"].is_null() && reply["type"] == "StateUpdate",
                "unexpected push"
            );
        }
    }
    async fn join(conn: Connection, id: Uuid, name: &str) -> Result<Self> {
        let game = Stream::open(&conn).await?;
        let mut p = Self {
            conn,
            game,
            server: Value::Null,
            room: Value::Null,
            revision: Value::Null,
            snapshot: Value::Null,
        };
        let ack = p
            .rpc("Hello", json!({"client_version":"a-chat-pressure"}))
            .await?;
        ensure!(ack["type"] == "HelloAck" && ack["server_instance_id"].is_string());
        p.server = ack["server_instance_id"].clone();
        let payload =
            json!({"mode":"join","display_name":name,"target_room_id":id,"experiment_run_id":null});
        let join = p.rpc("JoinRoom", payload).await?;
        ensure!(
            join["type"] == "JoinRoomResult" && join["payload"]["status"] == "applied",
            "join failed"
        );
        p.room = json!(id);
        Ok(p)
    }
    async fn strike(&mut self, peer: &mut Self) -> Result<()> {
        let card = self.snapshot["self_hand"]
            .as_array()
            .context("hand")?
            .iter()
            .find(|card| card["definition_id"] == "spark_strike")
            .context("fixed card")?;
        let payload = json!({"card_instance_id":card["card_instance_id"],
            "target":{"kind":"enemy","entity_id":self.snapshot["enemy"]["entity_id"]}});
        let reply = self.rpc("PlayCard", payload).await?;
        let update = peer.game.next().await?;
        let rev = self.revision.as_u64().context("revision")? + 1;
        ensure!(reply["type"] == "CommandResult" && reply["payload"]["status"] == "applied");
        ensure!(update["type"] == "StateUpdate" && update["payload"]["reason"] == "card_played");
        for msg in [reply, update] {
            let s = &msg["payload"]["snapshot"];
            ensure!(
                s["revision"] == rev && s["enemy"]["hp"] == 54,
                "play during pressure"
            );
        }
        self.revision = json!(rev);
        peer.revision = json!(rev);
        Ok(())
    }
    async fn check(&mut self) -> Result<()> {
        let msg = self.rpc("SyncState", json!({})).await?;
        let s = &msg["payload"]["snapshot"];
        ensure!(
            msg["type"] == "StateUpdate"
                && msg["payload"]["reason"] == "sync"
                && s["phase"] == "PlayerPhase"
                && s["room_id"] == self.room
                && s["revision"].is_number(),
            "game sync failed"
        );
        ensure!(
            self.revision.is_null() || s["revision"] == self.revision,
            "chat changed revision"
        );
        self.revision = s["revision"].clone();
        self.snapshot = s.clone();
        Ok(())
    }
}

async fn pressure(
    room: &RoomService,
    certs: &Path,
    port: u16,
    id: Uuid,
    play: bool,
    pause_after: u32,
    interval_ms: u64,
) -> Result<usize> {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(CertificateDer::from_pem_file(certs.join("ca.pem"))?)?;
    let tls = wtransport::tls::client::build_default_tls_config(Arc::new(roots), None);
    let mut flow = quinn::TransportConfig::default();
    flow.stream_receive_window(4096u32.into());
    let endpoint = Endpoint::client(
        ClientConfig::builder()
            .with_bind_default()
            .with_custom_tls_and_transport(tls, flow)
            .build(),
    )?;
    let url = format!("https://localhost:{port}{CHAT_PATH}");
    let connect = async || {
        endpoint
            .connect(
                ConnectOptions::builder(&url)
                    .add_header("origin", ORIGIN)
                    .build(),
            )
            .await
    };
    let mut a = Player::join(connect().await?, id, "alpha").await?;
    let mut b = Player::join(connect().await?, id, "beta").await?;
    a.check().await?;
    b.check().await?;
    let before = room.metrics();
    let mut send = Stream::open(&a.conn).await?;
    let mut slow = Stream::open(&b.conn).await?;
    for stream in [&mut send, &mut slow] {
        stream
            .send(json!({"v":1,"kind":"open","purpose":"tactics"}))
            .await?;
    }
    for stream in [&mut send, &mut slow] {
        let msg = stream.next().await?;
        ensure!(msg["kind"] == "bound" && msg["generation"] == 1);
    }
    for step in 1..=3 {
        let (src, dst, dir) = if step == 2 {
            (&mut slow, &mut send, "r2i")
        } else {
            (&mut send, &mut slow, "i2r")
        };
        src.send(json!({"v":1,"kind":"handshake","generation":1,"direction":dir,"step":step,"data":"AQIDBA=="})).await?;
        let msg = dst.next().await?;
        ensure!(msg["kind"] == "handshake" && msg["step"] == step);
    }
    // Allow one more record to fit after the last read. Each record after
    // confirmation is 3000 bytes before framing, within a 4096-byte window.
    let first_pending = pause_after + 2;
    for seq in 1..first_pending {
        if seq > 1 {
            sleep(Duration::from_millis(interval_ms)).await;
        }
        send.record(seq).await?;
        send.receipt(seq, "queued").await?;
        send.receipt(seq, "written").await?;
        if seq <= pause_after {
            let msg = slow.next().await?;
            ensure!(msg["kind"] == "record" && msg["generation"] == 1 && msg["seq"] == seq);
        }
    }
    // No more reads on the slow chat stream until the sender sees LIMIT.
    let start = room.metrics();
    let overflow = first_pending + 16;
    for seq in first_pending..overflow {
        sleep(Duration::from_millis(interval_ms)).await;
        send.record(seq).await?;
        send.receipt(seq, "queued").await?;
        if seq == 10 {
            if play {
                a.strike(&mut b).await?;
            }
            b.check().await?;
        }
    }
    sleep(Duration::from_millis(interval_ms)).await;
    send.record(overflow).await?;
    send.limit().await?;
    let end = room.metrics();
    ensure!(
        end.chat_active == 0
            && end.chat_closed == start.chat_closed + 1
            && end.chat_frames == start.chat_frames + 16,
        "unexpected forward or close count"
    );
    for seq in (pause_after + 1)..overflow {
        let msg = slow.next().await?;
        ensure!(
            msg["kind"] == "record" && msg["generation"] == 1 && msg["seq"] == seq,
            "drain order at {seq}"
        );
    }
    slow.limit().await?;
    a.check().await?;
    b.check().await?;
    let m = room.metrics();
    ensure!(
        m.chat_frames == end.chat_frames
            && m.bindings == 2
            && m.decided == before.decided + u64::from(play)
    );
    println!(
        "a_result=window=4096 pause_after={pause_after} interval_ms={interval_ms} overflow={overflow} LIMIT=2 sync=3 plays={}",
        u8::from(play)
    );
    Ok(m.bindings)
}

async fn run_pressure(play: bool, pause_after: u32, interval_ms: u64) -> Result<()> {
    let certs = Path::new(env!("A_S5_CERTS"));
    let (config, id) = fixed("F-NORMAL.json")?;
    let server = Server::bind(0, certs, Duration::from_secs(30))?;
    let port = server.port();
    let room = RoomService::spawn(config);
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(server.serve(room.clone(), async {
        stopped.await?;
        Ok(())
    }));
    let result = pressure(
        &room,
        certs,
        port,
        id.context("fixed room")?,
        play,
        pause_after,
        interval_ms,
    )
    .await;
    let _ = stop.send(());
    timeout(Duration::from_secs(5), task).await???;
    let _ = timeout(Duration::from_secs(3), room.shutdown()).await?;
    let connected = result?;
    let m = room.metrics();
    ensure!(
        m.rooms == 0
            && m.bindings == 0
            && m.ai_tasks == 0
            && m.cache_entries == 0
            && m.dequeued == m.enqueued
            && m.cleaned == 1
    );
    println!(
        "a_result=dequeued={} decided={} closed={} cleaned={}",
        m.dequeued,
        m.decided,
        connected - m.bindings,
        m.cleaned
    );
    Ok(())
}

#[tokio::test]
async fn chat_pressure_limit() -> Result<()> {
    run_pressure(false, 1, 205).await
}

#[tokio::test]
async fn chat_pressure_play() -> Result<()> {
    run_pressure(true, 1, 205).await
}

#[tokio::test]
async fn chat_pressure_play_spaced() -> Result<()> {
    run_pressure(true, 1, 260).await
}

#[tokio::test]
async fn chat_pressure_extra_read() -> Result<()> {
    run_pressure(true, 2, 205).await
}

#[tokio::test]
async fn chat_pressure_extra_read_spaced() -> Result<()> {
    run_pressure(true, 2, 260).await
}
