//! B-14 transport handoff against A's wire types and C's S4 domain.
//! A test driver owns the F-NORMAL seats. No production lobby or dedup cache.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sgl_domain::{self as domain, GameState};
use sgl_protocol::{self as wire, Action, Body, Request, Status, Uuid};
use sgl_transport::{ConnectionContext, Handler, ORIGIN, Peer, SendError, Server, frame};
use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, oneshot},
    time::timeout,
};
use wtransport::{
    ClientConfig, Connection, Endpoint, RecvStream, SendStream, endpoint::ConnectOptions,
};

fn fixture(name: &str) -> Result<Value> {
    let path = Path::new(env!("B14_FIXTURES")).join(name);
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

fn normal() -> Result<GameState> {
    Ok(serde_json::from_value(
        fixture("F-NORMAL.json")?["state"].take(),
    )?)
}

fn view(state: &GameState, seat: usize) -> Result<Box<wire::Snapshot>> {
    let projection = domain::snapshot(state, &state.players[seat].player_id);
    Ok(serde_json::from_value(serde_json::to_value(projection)?)?)
}

enum Event {
    Command(Peer, wire::Command),
    Closed(ConnectionContext),
}

struct Bridge(mpsc::Sender<Event>);
impl Handler for Bridge {
    fn handle(&self, peer: &Peer, request: Request) {
        let Request::Game(command) = request else {
            panic!("unexpected Web control")
        };
        self.0
            .try_send(Event::Command(peer.clone(), command))
            .expect("test queue");
    }
    fn disconnected(&self, ctx: ConnectionContext) {
        self.0
            .try_send(Event::Closed(ctx))
            .expect("disconnect queue");
    }
}

struct Client {
    connection: Connection,
    tx: SendStream,
    rx: RecvStream,
    ctx: ConnectionContext,
    seq: u64,
}

impl Client {
    async fn read(&mut self, kind: &str, id: Option<Uuid>) -> Result<Value> {
        let text = frame::read(&mut self.rx).await?.context("early FIN")?;
        ensure!(wire::valid_reply(&text), "invalid server evidence");
        let reply: Value = serde_json::from_str(&text)?;
        self.seq += 1;
        assert_eq!(reply["message_seq"], self.seq);
        assert_eq!(
            reply["server_instance_id"],
            json!(self.ctx.server_instance_id)
        );
        assert_eq!(reply["type"], kind);
        assert_eq!(reply["command_id"], json!(id));
        Ok(reply["payload"].clone())
    }

    async fn send(&mut self, state: &GameState, kind: &str, id: Uuid) -> Result<()> {
        let mut request = json!({
            "protocol_version": 1, "type":kind, "command_id":id,
            "server_instance_id":self.ctx.server_instance_id, "room_id":state.room_id,
            "battle_id":null, "round":null, "payload":{}
        });
        match kind {
            "JoinRoom" => {
                request["room_id"] = Value::Null;
                request["payload"] = json!({"mode":"join", "display_name":"same",
                    "target_room_id":state.room_id, "experiment_run_id":null});
            }
            "EndTurn" => {
                request["battle_id"] = json!(state.battle_id);
                request["round"] = json!(state.round);
            }
            "SyncState" | "LeaveRoom" => {}
            _ => panic!("unexpected test command"),
        }
        frame::write(&mut self.tx, &request.to_string()).await?;
        Ok(())
    }
}

struct Lab {
    port: u16,
    endpoint: Endpoint<wtransport::endpoint::endpoint_side::Client>,
    events: mpsc::Receiver<Event>,
    stop: oneshot::Sender<()>,
    server: tokio::task::JoinHandle<Result<()>>,
    bindings: HashMap<ConnectionContext, (String, usize)>,
}

impl Lab {
    fn start() -> Result<Self> {
        use rustls::pki_types::{CertificateDer, pem::PemObject};
        let dir = Path::new(env!("B14_CERTS"));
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
        let server = Server::bind(0, dir, Duration::from_secs(30))?;
        let port = server.port();
        let (sender, events) = mpsc::channel(16);
        let (stop, stopped) = oneshot::channel();
        let server = tokio::spawn(server.serve(Bridge(sender), async {
            stopped.await?;
            Ok(())
        }));
        Ok(Self {
            port,
            endpoint,
            events,
            stop,
            server,
            bindings: HashMap::new(),
        })
    }

    async fn connect(&self) -> Result<Client> {
        let url = format!("https://localhost:{}/game", self.port);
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
            "payload":{"client_version":"b14"}});
        frame::write(&mut tx, &hello.to_string()).await?;
        let text = frame::read(&mut rx).await?.context("missing HelloAck")?;
        ensure!(wire::valid_reply(&text));
        let ack: Value = serde_json::from_str(&text)?;
        assert_eq!(ack["type"], "HelloAck");
        assert_eq!(ack["message_seq"], 1);
        assert_eq!(ack["command_id"], json!(id));
        let ctx = ConnectionContext {
            server_instance_id: serde_json::from_value(ack["server_instance_id"].clone())?,
            connection_id: serde_json::from_value(ack["payload"]["connection_id"].clone())?,
        };
        Ok(Client {
            connection,
            tx,
            rx,
            ctx,
            seq: 1,
        })
    }

    async fn next(&mut self, client: &Client, id: Uuid) -> Result<(Peer, wire::Command)> {
        let Some(Event::Command(peer, command)) = self.events.recv().await else {
            anyhow::bail!("missing command");
        };
        assert_eq!(peer.context(), client.ctx);
        assert_eq!(command.command_id, id);
        assert_eq!(
            command.server_instance_id,
            Some(client.ctx.server_instance_id)
        );
        Ok((peer, command))
    }

    fn bind(&mut self, peer: &Peer, state: &GameState, seat: usize) -> Result<(), SendError> {
        let ctx = peer.context();
        assert!(
            self.bindings
                .insert(ctx, (state.room_id.clone(), seat))
                .is_none()
        );
        if let Err(error) = peer.mark_joined() {
            self.bindings.remove(&ctx);
            return Err(error);
        }
        Ok(())
    }

    // Fixture admission selects a seat server-side, never from the display name or IP.
    async fn join(&mut self, client: &mut Client, state: &GameState, seat: usize) -> Result<Peer> {
        let id = Uuid::new_v4();
        client.send(state, "JoinRoom", id).await?;
        let (peer, command) = self.next(client, id).await?;
        assert!(
            matches!(command.action, Action::JoinRoom { target_room_id: Some(room), .. }
            if room.to_string() == state.room_id)
        );
        self.bind(&peer, state, seat)?;
        let snapshot = view(state, seat)?;
        peer.send(
            Some(id),
            Body::JoinRoomResult(wire::JoinRoomResult {
                status: Status::Applied,
                code: None,
                player_id: Some(snapshot.viewer_player_id),
                snapshot: Some(snapshot),
            }),
        )?;
        let reply = client.read("JoinRoomResult", Some(id)).await?;
        assert_eq!(reply["status"], "applied");
        assert_eq!(reply["player_id"], state.players[seat].player_id);
        let key = ["viewer_a", "viewer_b"][seat];
        let mut expected = fixture("snapshots.json")?[key].take();
        expected["room_id"] = json!(state.room_id);
        ensure!(
            reply["snapshot"] == expected,
            "wrong fixture projection for seat {seat}"
        );
        Ok(peer)
    }

    fn seat(&self, peer: &Peer, command: &wire::Command) -> usize {
        let (room, seat) = &self.bindings[&peer.context()];
        assert_eq!(command.room_id.unwrap().to_string(), *room);
        *seat
    }

    async fn closed(&mut self, client: &Client) {
        assert!(matches!(self.events.recv().await, Some(Event::Closed(ctx)) if ctx == client.ctx));
        self.bindings.remove(&client.ctx);
    }

    async fn finish(mut self) -> Result<()> {
        assert!(self.bindings.is_empty());
        self.stop.send(()).unwrap();
        self.server.await??;
        assert!(self.events.recv().await.is_none(), "duplicate callback");
        Ok(())
    }
}

struct TestSource;
impl domain::Rng for TestSource {
    fn below(&mut self, upper: usize) -> usize {
        upper - 1
    }
}
impl domain::IdSource for TestSource {
    fn next_id(&mut self) -> String {
        Uuid::new_v4().to_string()
    }
}

fn verify_projection(reply: &Value, state: &GameState, seat: usize) -> Result<()> {
    let expected = serde_json::to_value(view(state, seat)?)?;
    ensure!(
        reply["snapshot"] == expected,
        "wrong projection for seat {seat}"
    );
    let text = reply.to_string();
    for card in &state.players[1 - seat].hand {
        ensure!(
            !text.contains(&card.card_instance_id),
            "opponent card ID leaked"
        );
    }
    Ok(())
}

async fn leave(lab: &mut Lab, client: &mut Client, state: &GameState) -> Result<()> {
    let id = Uuid::new_v4();
    client.send(state, "LeaveRoom", id).await?;
    let (peer, command) = lab.next(client, id).await?;
    assert!(matches!(command.action, Action::LeaveRoom {}));
    lab.seat(&peer, &command);
    peer.send_and_finish(
        Some(id),
        Body::LeaveRoomResult(wire::LeaveRoomResult {
            status: Status::Applied,
            code: None,
        }),
    )?;
    assert_eq!(peer.mark_joined(), Err(SendError::Closed));
    assert_eq!(
        client.read("LeaveRoomResult", Some(id)).await?["status"],
        "applied"
    );
    assert!(frame::read(&mut client.rx).await?.is_none());
    lab.closed(client).await;
    Ok(())
}

async fn sync(lab: &mut Lab, client: &mut Client, state: &GameState, id: Uuid) -> Result<()> {
    client.send(state, "SyncState", id).await?;
    let (peer, cmd) = lab.next(client, id).await?;
    assert!(matches!(cmd.action, Action::SyncState {}));
    let seat = lab.seat(&peer, &cmd);
    peer.send(
        Some(cmd.command_id),
        Body::StateUpdate(wire::StateUpdate {
            reason: "sync".into(),
            snapshot: view(state, seat)?,
        }),
    )?;
    let reply = client.read("StateUpdate", Some(id)).await?;
    assert_eq!(reply["reason"], "sync");
    verify_projection(&reply, state, seat)?;
    Ok(())
}

async fn advance_round(
    lab: &mut Lab,
    state: &mut GameState,
    players: &mut [Client; 2],
    peers: &[Peer; 2],
) -> Result<()> {
    let id = Uuid::new_v4();
    for actor in 0..2 {
        players[actor].send(state, "EndTurn", id).await?;
        let (peer, cmd) = lab.next(&players[actor], id).await?;
        assert!(matches!(cmd.action, Action::EndTurn {}));
        let seat = lab.seat(&peer, &cmd);
        assert_eq!(seat, actor);
        let result = domain::apply_command(
            state,
            &domain::BattleCommand::EndTurn,
            &domain::CommandContext {
                player_id: &state.players[seat].player_id,
                command_id: &cmd.command_id.to_string(),
                battle_id: &cmd.battle_id.unwrap().to_string(),
                round: cmd.round.unwrap(),
            },
            &mut TestSource,
            &mut TestSource,
        )?;
        *state = result.state;
        assert_eq!(state.revision, 6 + actor as u64);
        assert_eq!(result.events.len(), [1, 4][actor]);
        assert!(
            result
                .events
                .iter()
                .all(|e| e.revision == state.revision && e.trace_id == id.to_string())
        );
        assert_eq!(
            result.events[0].actor_id.as_ref(),
            Some(&state.players[seat].player_id)
        );

        // Domain actions go in public_log. No teaching nodes are synthesized here.
        peer.send(
            Some(id),
            Body::CommandResult(wire::CommandResult {
                status: Status::Applied,
                code: None,
                original: None,
                events: vec![],
                snapshot: view(state, seat)?,
            }),
        )?;
        let other = 1 - actor;
        let reason = ["turn_ended", "round_advanced"][actor];
        peers[other].send(
            None,
            Body::StateUpdate(wire::StateUpdate {
                reason: reason.into(),
                snapshot: view(state, other)?,
            }),
        )?;
        let direct = players[actor].read("CommandResult", Some(id)).await?;
        assert_eq!(direct["status"], "applied");
        verify_projection(&direct, state, seat)?;
        let push = players[other].read("StateUpdate", None).await?;
        assert_eq!(push["reason"], reason);
        verify_projection(&push, state, other)?;
    }
    assert_eq!(state.round, Some(2));
    assert_eq!(state.log.iter().filter(|e| e.kind == "end_turn").count(), 2);
    Ok(())
}

#[tokio::test]
async fn same_id_separate_players_commit_and_receive_private_snapshots() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut lab = Lab::start()?;
        let mut state = normal()?;
        let (a, b) = tokio::try_join!(lab.connect(), lab.connect())?;
        assert_eq!(a.ctx.server_instance_id, b.ctx.server_instance_id);
        assert_ne!(a.ctx.connection_id, b.ctx.connection_id);
        let mut players = [a, b];
        let peers = [
            lab.join(&mut players[0], &state, 0).await?,
            lab.join(&mut players[1], &state, 1).await?,
        ];
        advance_round(&mut lab, &mut state, &mut players, &peers).await?;
        leave(&mut lab, &mut players[0], &state).await?;
        leave(&mut lab, &mut players[1], &state).await?;
        lab.finish().await
    })
    .await?
}

#[tokio::test]
async fn wrong_instance_stops_before_room_and_does_not_consume_the_request_id() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut lab = Lab::start()?;
        let state = normal()?;
        let mut client = lab.connect().await?;
        lab.join(&mut client, &state, 0).await?;
        let id = Uuid::new_v4();
        let stale = json!({
            "protocol_version":1, "command_id":id, "server_instance_id":Uuid::new_v4(),
            "room_id":state.room_id, "battle_id":null, "round":null,
            "type":"SyncState", "payload":{}
        });
        frame::write(&mut client.tx, &stale.to_string()).await?;
        let error = client.read("ProtocolError", Some(id)).await?;
        assert_eq!(error["code"], "INSTANCE_MISMATCH");
        assert_eq!(error["fatal"], false);
        assert!(lab.events.is_empty());
        // B forwards each valid attempt, including retries. C owns idempotency.
        for _ in 0..2 {
            sync(&mut lab, &mut client, &state, id).await?;
        }
        leave(&mut lab, &mut client, &state).await?;
        lab.finish().await
    })
    .await?
}

#[tokio::test]
async fn disconnect_before_admission_rolls_back_and_reconnect_gets_new_identity() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut lab = Lab::start()?;
        let state = normal()?;
        let mut old = lab.connect().await?;
        let id = Uuid::new_v4();
        old.send(&state, "JoinRoom", id).await?;
        let (stale, _) = lab.next(&old, id).await?;
        old.connection.close(0u32.into(), b"cancel");
        lab.closed(&old).await;
        let mut new = lab.connect().await?;
        assert_ne!(old.ctx, new.ctx);
        lab.join(&mut new, &state, 0).await?;
        assert_eq!(lab.bind(&stale, &state, 0), Err(SendError::Closed));
        assert_eq!(lab.bindings.len(), 1);
        assert!(lab.bindings.contains_key(&new.ctx));
        leave(&mut lab, &mut new, &state).await?;
        lab.finish().await
    })
    .await?
}

#[tokio::test]
async fn four_connections_disconnect_aborts_only_one_fixture_room() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut lab = Lab::start()?;
        let mut first = normal()?;
        let mut second = normal()?;
        // Deliberately reuse both player IDs across rooms: only the connection key is unique.
        second.room_id = Uuid::new_v4().to_string();
        let (mut a, mut b, mut c, mut d) =
            tokio::try_join!(lab.connect(), lab.connect(), lab.connect(), lab.connect())?;
        let stale = lab.join(&mut a, &first, 0).await?;
        let survivor = lab.join(&mut b, &first, 1).await?;
        let peers = [
            lab.join(&mut c, &second, 0).await?,
            lab.join(&mut d, &second, 1).await?,
        ];
        let mut players = [c, d];
        assert_eq!(lab.bindings.len(), 4);
        a.connection.close(0u32.into(), b"network loss");
        lab.closed(&a).await;
        assert_eq!(lab.bindings.len(), 3);
        assert!(!lab.bindings.contains_key(&a.ctx));
        // The fixture driver stands in for C's future room abort and notification.
        first.phase = domain::Phase::Aborted;
        first.players[0].connected = false;
        first.revision += 1;
        let aborted = |seat| -> Result<Body> {
            Ok(Body::StateUpdate(wire::StateUpdate {
                reason: "aborted".into(),
                snapshot: view(&first, seat)?,
            }))
        };
        assert_eq!(stale.send(None, aborted(0)?), Err(SendError::Closed));
        survivor.send(None, aborted(1)?)?;
        let push = b.read("StateUpdate", None).await?;
        assert_eq!(push["snapshot"]["phase"], "Aborted");
        verify_projection(&push, &first, 1)?;
        let shared = Uuid::new_v4();
        for client in &mut players {
            sync(&mut lab, client, &second, shared).await?;
        }
        assert_eq!(second.revision, 5);
        advance_round(&mut lab, &mut second, &mut players, &peers).await?;
        leave(&mut lab, &mut b, &first).await?;
        for client in &mut players {
            leave(&mut lab, client, &second).await?;
        }
        lab.finish().await
    })
    .await?
}
