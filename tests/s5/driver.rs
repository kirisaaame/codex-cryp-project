//! Scripted transport handoff for test fixtures only. No production room logic.
use anyhow::{Result, ensure};
use s5_client::{Client, Clients, Observation, Trace};
use sgl_protocol::{self as wire, Request, Uuid};
use sgl_transport::{ConnectionContext, Handler, Peer, Server};
use std::{path::Path, time::Duration};
use tokio::sync::{mpsc, oneshot};

pub enum Event {
    Command(Peer, wire::Command),
    Closed(ConnectionContext),
}

struct Bridge(mpsc::Sender<Event>, Trace);
impl Handler for Bridge {
    fn handle(&self, peer: &Peer, request: Request) {
        let Request::Game(command) = request else {
            panic!("unexpected Web control")
        };
        self.1.observe(
            peer.context(),
            Some(command.command_id),
            Observation::HandlerCalled,
        );
        self.0
            .try_send(Event::Command(peer.clone(), command))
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
    pub async fn next(&mut self, c: &Client, id: Uuid) -> Result<(Peer, wire::Command)> {
        let Some(Event::Command(peer, cmd)) = self.events.recv().await else {
            anyhow::bail!("missing request")
        };
        ensure!(
            peer.context() == c.context()
                && cmd.command_id == id
                && cmd.server_instance_id == Some(c.context().server_instance_id),
            "wrong request source or ID"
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
    pub async fn finish(mut self) -> Result<Trace> {
        self.stop.send(()).unwrap();
        self.server.await??;
        ensure!(
            self.events.recv().await.is_none(),
            "extra request or disconnect"
        );
        Ok(self.clients.trace)
    }
}
