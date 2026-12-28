//! Test-only WebTransport client shared by B-14 and S5. No domain state or room driver.
#[cfg(test)]
mod checks;
mod request;
mod trace;
pub use request::{Intent, Packet};
pub use trace::{Observation, Trace};

use anyhow::{Context, Result, ensure};
use rustls::pki_types::{CertificateDer, pem::PemObject};
use serde_json::{Value, json};
use sgl_protocol::{self as wire, Snapshot, Uuid};
use sgl_transport::{ConnectionContext, ORIGIN, PATH, frame};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
    sync::Arc,
    time::Duration,
};
use wtransport::{
    ClientConfig, Connection, Endpoint, RecvStream, SendStream, endpoint::ConnectOptions,
};

pub struct Clients {
    endpoint: Endpoint<wtransport::endpoint::endpoint_side::Client>,
    pub trace: Trace,
}

impl Clients {
    pub fn new(dir: &Path) -> Result<Self> {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(CertificateDer::from_pem_file(dir.join("ca.pem"))?)?;
        let mut tls = wtransport::tls::client::build_default_tls_config(Arc::new(roots), None);
        tls.enable_early_data = false;
        let endpoint = Endpoint::client(
            ClientConfig::builder()
                .with_bind_default()
                .with_custom_tls(tls)
                .build(),
        )?;
        Ok(Self {
            endpoint,
            trace: Trace::default(),
        })
    }

    pub async fn connect(&self, port: u16) -> Result<Client> {
        let url = format!("https://localhost:{port}{PATH}");
        let connection = self
            .endpoint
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
            "payload":{"client_version":"b15"}});
        frame::write(&mut tx, &hello.to_string()).await?;
        let ack = decode(&frame::read(&mut rx).await?.context("missing HelloAck")?)?;
        ensure!(
            ack["type"] == "HelloAck" && ack["message_seq"] == 1 && ack["command_id"] == json!(id),
            "wrong HelloAck"
        );
        let ctx = ConnectionContext {
            server_instance_id: serde_json::from_value(ack["server_instance_id"].clone())?,
            connection_id: serde_json::from_value(ack["payload"]["connection_id"].clone())?,
        };
        self.trace
            .client(ctx, Some(id), "HelloAck", 1, &ack["payload"]);
        Ok(Client {
            connection,
            tx,
            rx,
            session: Session::new(ctx),
            trace: self.trace.clone(),
        })
    }
}

fn decode(text: &str) -> Result<Value> {
    ensure!(wire::valid_reply(text), "invalid server evidence");
    let m: Value = serde_json::from_str(text)?;
    ensure!(m["protocol_version"] == 1, "expected v1");
    Ok(m)
}

struct Session {
    ctx: ConnectionContext,
    seq: u64,
    view: Option<Snapshot>,
    last_revision: u64,
    pending: HashMap<Uuid, VecDeque<(&'static str, Option<Uuid>)>>,
    hidden: HashSet<Uuid>,
}

impl Session {
    fn new(ctx: ConnectionContext) -> Self {
        Self {
            ctx,
            seq: 1,
            view: None,
            last_revision: 0,
            pending: HashMap::new(),
            hidden: HashSet::new(),
        }
    }

    fn sent(&mut self, p: &Packet) {
        self.pending
            .entry(p.id)
            .or_default()
            .push_back((p.reply, p.room));
    }

    fn accept(
        &mut self,
        text: Option<&str>,
        kind: &str,
        id: Option<Uuid>,
        discard: bool,
    ) -> Result<Value> {
        let text = text.context("early FIN")?;
        let web = kind == "ControlResult";
        let m = if web {
            ensure!(wire::valid_reply(text), "invalid control reply");
            let m: Value = serde_json::from_str(text)?;
            ensure!(
                m["protocol_version"] == "web-demo/1" && m.get("message_seq").is_none(),
                "expected unsequenced Web reply"
            );
            m
        } else {
            let m = decode(text)?;
            ensure!(m["message_seq"] == self.seq + 1, "sequence gap");
            ensure!(
                m["server_instance_id"] == json!(self.ctx.server_instance_id),
                "wrong instance"
            );
            m
        };
        ensure!(
            m["type"] == kind && m["command_id"] == json!(id),
            "wrong reply type or ID"
        );
        let payload = &m["payload"];
        let target = if let Some(id) = id {
            let &(expected, room) = self
                .pending
                .get(&id)
                .and_then(VecDeque::front)
                .context("unsolicited reply")?;
            ensure!(
                kind == expected || kind == "ProtocolError",
                "unexpected reply for command"
            );
            room
        } else {
            ensure!(
                matches!(kind, "StateUpdate" | "RoomClosed" | "ProtocolError"),
                "expected push"
            );
            None
        };
        if kind == "StateUpdate" {
            ensure!(
                (payload["reason"] == "sync") == id.is_some(),
                "sync/push mismatch"
            );
        }
        if !self.hidden.is_empty() {
            let normalized = m.to_string();
            ensure!(
                !self
                    .hidden
                    .iter()
                    .any(|card| normalized.contains(&card.to_string())),
                "opponent card ID leaked"
            );
        }
        if !payload["snapshot"].is_null() {
            let s: Snapshot = serde_json::from_value(payload["snapshot"].clone())?;
            ensure!(target.is_none_or(|r| r == s.room_id), "wrong target room");
            if let Some(prev) = &self.view {
                ensure!(
                    s.room_id == prev.room_id && s.viewer_player_id == prev.viewer_player_id,
                    "wrong room or viewer"
                );
            } else {
                ensure!(kind == "JoinRoomResult", "snapshot before admission");
            }
            let mut cards = HashSet::new();
            ensure!(s.revision >= self.last_revision, "revision went backwards");
            ensure!(
                s.self_hand.iter().all(|c| cards.insert(c.card_instance_id)),
                "duplicate hand instance"
            );
            self.last_revision = s.revision;
            if !discard {
                self.view = Some(s);
            }
        }
        if let Some(id) = id {
            let queue = self.pending.get_mut(&id).unwrap();
            queue.pop_front();
            if queue.is_empty() {
                self.pending.remove(&id);
            }
        }
        if !web {
            self.seq += 1;
        }
        Ok(payload.clone())
    }
}

/// Compare two independently delivered views of the same committed revision.
pub fn check_views(a: &Snapshot, b: &Snapshot) -> Result<()> {
    ensure!(
        a.viewer_player_id != b.viewer_player_id,
        "same viewer on both connections"
    );
    let public = |s: &Snapshot| -> Result<Value> {
        let mut data = serde_json::to_value(s)?;
        data["viewer_player_id"] = Value::Null;
        data["self_hand"] = Value::Null;
        Ok(data)
    };
    ensure!(public(a)? == public(b)?, "inconsistent public state");
    for (own, other) in [(a, b), (b, a)] {
        let text = serde_json::to_string(own)?;
        ensure!(
            !other
                .self_hand
                .iter()
                .any(|card| text.contains(&card.card_instance_id.to_string())),
            "private hand overlaps another view"
        );
    }
    Ok(())
}

pub struct Client {
    connection: Connection,
    tx: SendStream,
    rx: RecvStream,
    session: Session,
    trace: Trace,
}

impl Client {
    pub fn context(&self) -> ConnectionContext {
        self.session.ctx
    }
    pub fn view(&self) -> Result<&Snapshot> {
        self.session.view.as_ref().context("no delivered snapshot")
    }
    pub fn sequence(&self) -> u64 {
        self.session.seq
    }

    /// Private test oracle only. Never used for request construction or written to evidence.
    pub fn forbid_cards(&mut self, ids: impl IntoIterator<Item = Uuid>) {
        self.session.hidden = ids.into_iter().collect();
    }
    pub fn prepare(&self, id: Uuid, intent: Intent<'_>) -> Result<Packet> {
        Packet::build(self.context(), self.session.view.as_ref(), id, intent)
    }
    pub async fn send(&mut self, id: Uuid, intent: Intent<'_>) -> Result<()> {
        self.write(&self.prepare(id, intent)?).await
    }
    pub async fn write(&mut self, p: &Packet) -> Result<()> {
        ensure!(
            p.owner == self.context(),
            "packet belongs to another connection"
        );
        self.trace
            .writing(self.context(), p.id, p.room, p.variant, &p.text);
        if let Err(error) = frame::write(&mut self.tx, &p.text).await {
            self.record(Some(p.id), "write_failed", &Value::Null);
            return Err(error.into());
        }
        self.session.sent(p);
        self.record(Some(p.id), "sent", &Value::Null);
        Ok(())
    }
    pub async fn write_pair(&mut self, first: &Packet, second: &Packet) -> Result<()> {
        self.write(first).await?;
        self.write(second).await
    }
    fn record(&self, id: Option<Uuid>, event: &str, payload: &Value) {
        self.trace
            .client(self.context(), id, event, self.sequence(), payload);
    }
    async fn receive(&mut self, kind: &str, id: Option<Uuid>, discard: bool) -> Result<Value> {
        let frame = frame::read(&mut self.rx).await?;
        if frame.is_none() {
            self.record(id, "early_fin", &Value::Null);
        }
        let payload = self.session.accept(frame.as_deref(), kind, id, discard)?;
        self.record(id, if discard { "discarded" } else { kind }, &payload);
        Ok(payload)
    }
    pub async fn read(&mut self, kind: &str, id: Option<Uuid>) -> Result<Value> {
        self.receive(kind, id, false).await
    }
    /// Lose the response at application level only. Consume and validate its wire sequence.
    pub async fn discard(&mut self, p: &Packet) -> Result<()> {
        ensure!(p.owner == self.context(), "wrong connection");
        self.receive(p.reply, Some(p.id), true).await?;
        Ok(())
    }
    pub async fn pause_reads(&mut self, delay: Duration) {
        self.record(None, "pause", &Value::Null);
        tokio::time::sleep(delay).await;
        self.record(None, "resume", &Value::Null);
    }
    pub async fn expect_fin(&mut self) -> Result<()> {
        ensure!(self.session.pending.is_empty(), "FIN before replies");
        ensure!(
            frame::read(&mut self.rx).await?.is_none(),
            "unexpected frame before FIN"
        );
        self.record(None, "FIN", &Value::Null);
        Ok(())
    }
    pub fn disconnect(&self) {
        self.record(None, "close", &Value::Null);
        self.connection.close(0u32.into(), b"test disconnect");
    }
}
