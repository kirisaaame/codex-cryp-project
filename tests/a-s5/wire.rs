//! The scripted client expects JoinRoom before the first snapshot and a known
//! reply type. QuickStart pushes first, and rate errors arrive without IDs.
use super::*;
use rustls::pki_types::{CertificateDer, pem::PemObject};
use sgl_protocol::Snapshot;
use sgl_transport::{ORIGIN, PATH, frame};
use wtransport::{
    ClientConfig, Connection, Endpoint, RecvStream, SendStream, endpoint::ConnectOptions,
};

type ClientEndpoint = Endpoint<wtransport::endpoint::endpoint_side::Client>;

#[path = "resume.rs"]
mod resume;

struct Wire {
    _endpoint: Arc<ClientEndpoint>,
    conn: Connection,
    tx: SendStream,
    rx: RecvStream,
    seq: u64,
    instance: Option<Uuid>,
}
impl Wire {
    async fn connect(port: u16) -> Result<Self> {
        Self::open(port, Self::endpoint(None)?).await
    }
    fn endpoint(resumption: Option<rustls::client::Resumption>) -> Result<Arc<ClientEndpoint>> {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(CertificateDer::from_pem_file(
            Path::new(env!("A_S5_CERTS")).join("ca.pem"),
        )?)?;
        let mut tls = wtransport::tls::client::build_default_tls_config(Arc::new(roots), None);
        tls.enable_early_data = false;
        if let Some(store) = resumption {
            tls.resumption = store;
        }
        let endpoint = Endpoint::client(
            ClientConfig::builder()
                .with_bind_default()
                .with_custom_tls(tls)
                .build(),
        )?;
        Ok(Arc::new(endpoint))
    }
    async fn open(port: u16, endpoint: Arc<ClientEndpoint>) -> Result<Self> {
        let url = format!("https://localhost:{port}{PATH}");
        let conn = endpoint
            .connect(
                ConnectOptions::builder(&url)
                    .add_header("origin", ORIGIN)
                    .build(),
            )
            .await?;
        let (tx, rx) = conn.open_bi().await?.await?;
        let mut client = Self {
            _endpoint: endpoint,
            conn,
            tx,
            rx,
            seq: 0,
            instance: None,
        };
        let hello = client.command("Hello", None, json!({"client_version":"a-s5"}));
        client.send(&hello).await?;
        let ack = client.receive().await?;
        ensure!(ack["type"] == "HelloAck" && ack["command_id"] == hello["command_id"]);
        client.instance = Some(serde_json::from_value(ack["server_instance_id"].clone())?);
        Ok(client)
    }
    fn command(&self, kind: &str, view: Option<&Snapshot>, payload: Value) -> Value {
        let battle = view.filter(|_| matches!(kind, "PlayCard" | "EndTurn"));
        json!({"type":kind,"command_id":Uuid::new_v4(),"protocol_version":1,
            "server_instance_id":self.instance,"room_id":view.map(|s|s.room_id),
            "battle_id":battle.and_then(|s|s.battle_id),"round":battle.and_then(|s|s.round),"payload":payload})
    }
    async fn send(&mut self, m: &Value) -> Result<()> {
        frame::write(&mut self.tx, &m.to_string()).await?;
        Ok(())
    }
    async fn receive(&mut self) -> Result<Value> {
        let raw = frame::read(&mut self.rx).await?.context("early FIN")?;
        ensure!(sgl_protocol::valid_reply(&raw), "reply schema");
        let m: Value = serde_json::from_str(&raw)?;
        if m["protocol_version"] == 1 {
            self.seq += 1;
            ensure!(m["message_seq"] == self.seq);
            if let Some(id) = self.instance {
                ensure!(m["server_instance_id"] == json!(id));
            }
        } else {
            ensure!(m["protocol_version"] == "web-demo/1" && m.get("message_seq").is_none());
        }
        Ok(m)
    }
    fn close(&self) {
        self.conn.close(0u32.into(), b"done");
    }
}

#[tokio::test]
async fn s5_14_rate() -> Result<()> {
    serve(RoomConfig::default(), None, 0, async |lab| {
        let mut c = Wire::connect(lab.port).await?;
        let create = c.command(
            "JoinRoom",
            None,
            json!({"mode":"create","display_name":"rate",
            "target_room_id":null,"experiment_run_id":null}),
        );
        c.send(&create).await?;
        let joined = c.receive().await?;
        ensure!(
            joined["command_id"] == create["command_id"]
                && joined["payload"]["status"] == "applied"
        );
        let view: Snapshot = serde_json::from_value(joined["payload"]["snapshot"].clone())?;
        let mut ids = std::collections::HashSet::new();
        let mut bytes = Vec::new();
        let burst = 52;
        for _ in 0..burst {
            let m = c.command("SyncState", Some(&view), json!({}));
            ids.insert(m["command_id"].clone());
            frame::write(&mut bytes, &m.to_string()).await?;
        }
        c.tx.write_all(&bytes).await?;
        let mut limited = 0;
        for _ in 0..burst {
            let m = c.receive().await?;
            if m["type"] == "StateUpdate" {
                ensure!(
                    ids.remove(&m["command_id"])
                        && m["payload"]["snapshot"] == joined["payload"]["snapshot"]
                );
            } else {
                ensure!(
                    m["type"] == "ProtocolError"
                        && m["command_id"].is_null()
                        && m["payload"]["code"] == "RATE_LIMITED"
                        && m["payload"]["fatal"] == false
                );
                limited += 1;
            }
        }
        ensure!(limited > 0 && limited == ids.len() && limited < burst);
        ensure!(lab.service.metrics().enqueued as usize == 1 + burst - limited);
        sleep(Duration::from_millis(150)).await;
        let sync = c.command("SyncState", Some(&view), json!({}));
        c.send(&sync).await?;
        let recovered = c.receive().await?;
        ensure!(
            recovered["command_id"] == sync["command_id"]
                && recovered["payload"]["snapshot"] == joined["payload"]["snapshot"]
        );
        ensure!(lab.service.metrics().cache_entries == 0);
        println!("a_result=burst={burst} limited={limited} recovered=1");
        c.close();
        lab.finish(1, 1, 0).await
    })
    .await
}

fn human_view(m: &Value, owner: Uuid, bot: Uuid) -> Result<Snapshot> {
    let s: Snapshot = serde_json::from_value(m["payload"]["snapshot"].clone())?;
    ensure!(s.viewer_player_id == owner && s.players.len() == 2 && owner != bot);
    let player = s
        .players
        .iter()
        .find(|p| p.player_id == owner)
        .context("missing human")?;
    ensure!(
        s.players.iter().any(|p| p.player_id == bot)
            && s.self_hand.len() == player.hand_count as usize
    );
    ensure!(s.players.iter().all(|p| p.display_name == "回声 · AI 队友"));
    Ok(s)
}

#[tokio::test]
async fn s5_16_ai() -> Result<()> {
    let cfg = RoomConfig {
        bot_delay: Duration::from_millis(60),
        ..RoomConfig::default()
    };
    serve(cfg, None, 0, ai_battle).await
}

async fn ai_battle(lab: &Lab) -> Result<()> {
    let mut c = Wire::connect(lab.port).await?;
    let id = Uuid::new_v4();
    c.send(
        &json!({"web_demo_version":1,"type":"QuickStart","command_id":id,
            "scenario":"normal","display_name":"回声 · AI 队友"}),
    )
    .await?;
    let control = c.receive().await?;
    ensure!(
        control["type"] == "ControlResult"
            && control["command_id"] == json!(id)
            && control["payload"]["status"] == "applied",
        "quick start"
    );
    let bot = serde_json::from_value(control["payload"]["bot_player_id"].clone())?;
    let first = c.receive().await?;
    ensure!(
        first["type"] == "StateUpdate"
            && first["command_id"].is_null()
            && first["payload"]["reason"] == "battle_started"
    );
    let me = serde_json::from_value(first["payload"]["snapshot"]["host_player_id"].clone())?;
    let mut s = human_view(&first, me, bot)?;
    let mut guest = lab.clients.connect(lab.port).await?;
    let attempt = guest.prepare(
        Uuid::new_v4(),
        Intent::Join {
            name: "回声 · AI 队友",
            target: Some(s.room_id),
        },
    )?;
    let denial = rpc(&mut guest, &attempt, "JoinRoomResult").await?;
    ensure!(
        denial["status"] == "rejected"
            && denial["code"] == "ROOM_FULL"
            && denial["snapshot"].is_null()
    );
    guest.disconnect();
    let mut bot_pushes = 0;
    let mut tasks = 0;
    let mut human_moves = 0;
    for _ in 0..8 {
        if s.phase != "PlayerPhase" {
            break;
        }
        let round = s.round;
        let card = s
            .self_hand
            .iter()
            .find(|k| matches!(k.definition_id.as_str(), "spark_strike" | "heavy_pulse"))
            .context("attack")?;
        let play=c.command("PlayCard",Some(&s),json!({"card_instance_id":card.card_instance_id,
                "target":{"kind":"enemy","entity_id":s.enemy.as_ref().context("enemy")?.entity_id}}));
        let end = c.command("EndTurn", Some(&s), json!({}));
        for request in [play, end] {
            c.send(&request).await?;
            let reply = c.receive().await?;
            ensure!(
                reply["type"] == "CommandResult" && reply["command_id"] == request["command_id"]
            );
            check(&reply["payload"], "applied", None, s.revision + 1)?;
            s = human_view(&reply, me, bot)?;
            human_moves += 1;
            if s.phase != "PlayerPhase" {
                break;
            }
        }
        if s.phase != "PlayerPhase" {
            break;
        }
        tasks = tasks.max(lab.service.metrics().ai_tasks);
        while s.phase == "PlayerPhase" && s.round == round {
            let push = c.receive().await?;
            ensure!(push["type"] == "StateUpdate" && push["command_id"].is_null());
            let next = human_view(&push, me, bot)?;
            ensure!(
                next.revision == s.revision + 1
                    && next
                        .public_log
                        .iter()
                        .any(|e| e.revision == next.revision && e.actor_id == Some(bot)),
                "bot attribution"
            );
            if next.round == s.round && next.phase == "PlayerPhase" {
                let cards = |v: &Snapshot| {
                    v.self_hand
                        .iter()
                        .map(|k| k.card_instance_id)
                        .collect::<Vec<_>>()
                };
                ensure!(
                    cards(&next) == cards(&s),
                    "AI changed human hand during its turn"
                );
            }
            bot_pushes += 1;
            s = next;
        }
    }
    ensure!(matches!(s.phase.as_str(), "Victory" | "Defeat") && tasks == 1 && bot_pushes > 0);
    ensure!(
        lab.service.metrics().cache_entries == 1 + human_moves + bot_pushes,
        "missing AI verdict"
    );
    println!(
        "a_result=phase={} AI_pushes={bot_pushes} max_tasks={tasks} guest=ROOM_FULL",
        s.phase
    );
    c.close();
    lab.finish(2, 1, 0).await
}
