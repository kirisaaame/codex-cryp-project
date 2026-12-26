//! Scripted transport handoff for test fixtures only. No production room logic.
use anyhow::{Result, ensure};
use s5_client::{Client, Clients, Observation, Trace};
use serde_json::{Value, json};
use sgl_protocol::{self as wire, Request, Uuid};
use sgl_transport::{ConnectionContext, Handler, Peer, Server};
use std::{path::Path, time::Duration};
use tokio::sync::{mpsc, oneshot};

pub enum Event {
    Request(Peer, Request),
    Closed(ConnectionContext),
}

struct Bridge(mpsc::Sender<Event>, Trace);
impl Handler for Bridge {
    fn handle(&self, peer: &Peer, request: Request) {
        self.1.observe(
            peer.context(),
            Some(request.id()),
            Observation::HandlerCalled,
        );
        self.0
            .try_send(Event::Request(peer.clone(), request))
            .expect("test queue");
    }
    fn disconnected(&self, ctx: ConnectionContext) {
        self.1.observe(ctx, None, Observation::Disconnected);
        self.0
            .try_send(Event::Closed(ctx))
            .expect("disconnect queue");
    }
}

pub struct Script {
    clients: Clients,
    port: u16,
    pub events: mpsc::Receiver<Event>,
    stop: oneshot::Sender<()>,
    server: tokio::task::JoinHandle<Result<()>>,
}

impl Script {
    pub fn start() -> Result<Self> {
        let dir = Path::new(env!("B14_CERTS"));
        let clients = Clients::new(dir)?;
        let server = Server::bind(0, dir, Duration::from_secs(30))?;
        let port = server.port();
        let (sender, events) = mpsc::channel(16);
        let (stop, stopped) = oneshot::channel();
        let server = tokio::spawn(server.serve(Bridge(sender, clients.trace.clone()), async {
            stopped.await?;
            Ok(())
        }));
        Ok(Self {
            clients,
            port,
            events,
            stop,
            server,
        })
    }
    pub async fn request(&mut self, c: &Client, id: Uuid) -> Result<(Peer, Request)> {
        let Some(Event::Request(peer, req)) = self.events.recv().await else {
            anyhow::bail!("missing request")
        };
        ensure!(
            peer.context() == c.context() && req.id() == id,
            "wrong request source or ID"
        );
        Ok((peer, req))
    }
    pub async fn next(&mut self, c: &Client, id: Uuid) -> Result<(Peer, wire::Command)> {
        let (peer, Request::Game(cmd)) = self.request(c, id).await? else {
            anyhow::bail!("expected game request")
        };
        ensure!(
            cmd.server_instance_id == Some(c.context().server_instance_id),
            "wrong instance"
        );
        Ok((peer, cmd))
    }
    pub async fn connect(&self) -> Result<Client> {
        self.clients.connect(self.port).await
    }
    pub async fn closed(&mut self, c: &Client) -> Result<()> {
        ensure!(
            matches!(self.events.recv().await,Some(Event::Closed(ctx)) if ctx==c.context()),
            "wrong disconnect"
        );
        Ok(())
    }
    pub async fn finish(mut self, case: &str) -> Result<Vec<Value>> {
        self.stop.send(()).unwrap();
        self.server.await??;
        ensure!(
            self.events.recv().await.is_none(),
            "extra request or disconnect"
        );
        export(self.clients.trace, case)
    }
}

fn export(trace: Trace, case: &str) -> Result<Vec<Value>> {
    let mut report = trace.report();
    report["case"] = json!(case);
    report["run"] = json!(std::env::var("S5_RUN").unwrap_or_default());
    ensure!(report["unobserved"] == json!(["Enqueued", "Dequeued", "Decided", "Cleaned"]));
    let text = serde_json::to_string_pretty(&report)?;
    for forbidden in [
        "test-name",
        "self_hand",
        "room_id",
        "card_instance_id",
        "snapshot",
        "payload",
        "target",
        "player_id",
    ] {
        ensure!(!text.contains(forbidden), "non-allowlisted evidence");
    }
    for token in text.split('"') {
        ensure!(
            Uuid::parse_str(token).is_err(),
            "raw identifier in evidence"
        );
    }
    if let Some(dir) = std::env::var_os("S5_OUTPUT").filter(|s| !s.is_empty()) {
        use std::io::Write;
        ensure!(
            case.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
            "invalid case alias"
        );
        let path = Path::new(&dir).join(format!("{case}.json"));
        std::fs::File::create_new(path)?.write_all(text.as_bytes())?;
    }
    Ok(report["observations"].as_array().unwrap().clone())
}
