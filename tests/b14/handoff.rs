//! B-14 transport handoff against A's wire types and C's S4 domain.
//! A test driver owns the F-NORMAL seats. No production lobby or dedup cache.
#[path = "../s5/driver.rs"]
mod driver;
use anyhow::{Result, ensure};
use driver::Script;
use s5_client::{Client, Intent};
use serde_json::{Value, json};
use sgl_domain::{self as domain, GameState};
use sgl_protocol::{self as wire, Action, Body, Status, Uuid};
use sgl_transport::{ConnectionContext, Peer, SendError};
use std::{collections::HashMap, path::Path, time::Duration};
use tokio::time::timeout;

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

struct Lab {
    script: Script,
    bindings: HashMap<ConnectionContext, (String, usize)>,
}

impl Lab {
    fn start() -> Result<Self> {
        Ok(Self {
            script: Script::start()?,
            bindings: HashMap::new(),
        })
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
        client
            .send(
                id,
                Intent::Join {
                    name: "same",
                    target: Some(state.room_id.parse()?),
                },
            )
            .await?;
        let (peer, command) = self.script.next(client, id).await?;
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

    async fn closed(&mut self, client: &Client) -> Result<()> {
        self.script.closed(client).await?;
        self.bindings.remove(&client.context());
        Ok(())
    }

    async fn finish(self, case: &str) -> Result<()> {
        assert!(self.bindings.is_empty());
        self.script.finish(case).await?;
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

async fn leave(lab: &mut Lab, client: &mut Client) -> Result<()> {
    let id = Uuid::new_v4();
    client.send(id, Intent::Leave).await?;
    let (peer, command) = lab.script.next(client, id).await?;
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
    client.expect_fin().await?;
    lab.closed(client).await?;
    Ok(())
}

async fn sync(lab: &mut Lab, client: &mut Client, state: &GameState, id: Uuid) -> Result<()> {
    client.send(id, Intent::Sync).await?;
    let (peer, cmd) = lab.script.next(client, id).await?;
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
        players[actor].send(id, Intent::End).await?;
        let (peer, cmd) = lab.script.next(&players[actor], id).await?;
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
        s5_client::check_views(players[0].view()?, players[1].view()?)?;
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
        let (a, b) = tokio::try_join!(lab.script.connect(), lab.script.connect())?;
        assert_eq!(
            a.context().server_instance_id,
            b.context().server_instance_id
        );
        assert_ne!(a.context().connection_id, b.context().connection_id);
        let mut players = [a, b];
        let peers = [
            lab.join(&mut players[0], &state, 0).await?,
            lab.join(&mut players[1], &state, 1).await?,
        ];
        advance_round(&mut lab, &mut state, &mut players, &peers).await?;
        leave(&mut lab, &mut players[0]).await?;
        leave(&mut lab, &mut players[1]).await?;
        lab.finish("B14-01").await
    })
    .await?
}

#[tokio::test]
async fn wrong_instance_stops_before_room_and_does_not_consume_the_request_id() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut lab = Lab::start()?;
        let state = normal()?;
        let mut client = lab.script.connect().await?;
        lab.join(&mut client, &state, 0).await?;
        let id = Uuid::new_v4();
        let stale = client
            .prepare(id, Intent::Sync)?
            .change(|m| m["server_instance_id"] = json!(Uuid::new_v4()))?;
        client.write(&stale).await?;
        let error = client.read("ProtocolError", Some(id)).await?;
        assert_eq!(error["code"], "INSTANCE_MISMATCH");
        assert_eq!(error["fatal"], false);
        assert!(lab.script.events.is_empty());
        // B forwards each valid attempt, including retries. C owns idempotency.
        for _ in 0..2 {
            sync(&mut lab, &mut client, &state, id).await?;
        }
        leave(&mut lab, &mut client).await?;
        lab.finish("B14-02").await
    })
    .await?
}

#[tokio::test]
async fn disconnect_before_admission_rolls_back_and_reconnect_gets_new_identity() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut lab = Lab::start()?;
        let state = normal()?;
        let mut old = lab.script.connect().await?;
        let id = Uuid::new_v4();
        old.send(
            id,
            Intent::Join {
                name: "same",
                target: Some(state.room_id.parse()?),
            },
        )
        .await?;
        let (stale, _) = lab.script.next(&old, id).await?;
        old.disconnect();
        lab.closed(&old).await?;
        let mut new = lab.script.connect().await?;
        assert_ne!(old.context(), new.context());
        lab.join(&mut new, &state, 0).await?;
        assert_eq!(lab.bind(&stale, &state, 0), Err(SendError::Closed));
        assert_eq!(lab.bindings.len(), 1);
        assert!(lab.bindings.contains_key(&new.context()));
        leave(&mut lab, &mut new).await?;
        lab.finish("B14-03").await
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
        let (mut a, mut b, mut c, mut d) = tokio::try_join!(
            lab.script.connect(),
            lab.script.connect(),
            lab.script.connect(),
            lab.script.connect()
        )?;
        let stale = lab.join(&mut a, &first, 0).await?;
        let survivor = lab.join(&mut b, &first, 1).await?;
        let peers = [
            lab.join(&mut c, &second, 0).await?,
            lab.join(&mut d, &second, 1).await?,
        ];
        let mut players = [c, d];
        assert_eq!(lab.bindings.len(), 4);
        a.disconnect();
        lab.closed(&a).await?;
        assert_eq!(lab.bindings.len(), 3);
        assert!(!lab.bindings.contains_key(&a.context()));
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
        leave(&mut lab, &mut b).await?;
        for client in &mut players {
            leave(&mut lab, client).await?;
        }
        lab.finish("B14-04").await
    })
    .await?
}
