//! Real loopback transport with scripted responses, never an S5 verdict.
mod driver;

use anyhow::{Result, ensure};
use driver::Script;
use s5_client::{Client, Intent, Trace};
use serde_json::{Value, json};
use sgl_protocol::{self as wire, Action, Body, Snapshot, Status, Uuid};
use sgl_transport::Peer;
use std::{fs, path::Path, time::Duration};
use tokio::time::timeout;

fn sample(key: &str) -> Result<Snapshot> {
    let mut doc: Value = serde_json::from_slice(&fs::read(
        Path::new(env!("B14_FIXTURES")).join("snapshots.json"),
    )?)?;
    Ok(serde_json::from_value(doc[key].take())?)
}

impl Script {
    async fn admit(&mut self, s: Snapshot, target: Option<Uuid>) -> Result<(Client, Peer)> {
        let mut c = self.connect().await?;
        let id = Uuid::new_v4();
        c.send(
            id,
            Intent::Join {
                name: "test-name",
                target,
            },
        )
        .await?;
        let (peer, cmd) = self.next(&c, id).await?;
        ensure!(
            matches!(cmd.action, Action::JoinRoom { target_room_id, .. } if target_room_id == target)
        );
        peer.mark_joined()?;
        peer.send(
            Some(id),
            Body::JoinRoomResult(wire::JoinRoomResult {
                status: Status::Applied,
                code: None,
                player_id: Some(s.viewer_player_id),
                snapshot: Some(Box::new(s)),
            }),
        )?;
        c.read("JoinRoomResult", Some(id)).await?;
        Ok((c, peer))
    }
}

// Vary revision and round only, without simulating C's rules or dedup cache.
fn result(
    status: Status,
    code: Option<&str>,
    original: Option<wire::Original>,
    revision: u64,
) -> Result<Body> {
    let mut s = sample("viewer_a")?;
    s.revision = revision;
    if revision == 7 {
        s.round = Some(2);
    }
    Ok(Body::CommandResult(wire::CommandResult {
        status,
        code: code.map(str::to_owned),
        original,
        snapshot: Box::new(s),
        events: vec![],
    }))
}

fn export(trace: Trace, name: &str) -> Result<Vec<Value>> {
    let report = trace.report();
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
    fs::write(Path::new(env!("S5_OUTPUT")).join(name), text)?;
    Ok(report["observations"].as_array().unwrap().clone())
}

#[tokio::test]
async fn discarded_receipt_replay_and_changed_target_use_original_id() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut script = Script::start()?;
        let (mut c, peer) = script.admit(sample("viewer_a")?, None).await?;
        let s = c.view()?;
        let card = s.self_hand[0].card_instance_id;
        let target = s.enemy.as_ref().unwrap().entity_id;
        let id = Uuid::new_v4();
        let play = c.prepare(
            id,
            Intent::Play {
                card,
                kind: "enemy",
                target,
            },
        )?;
        let changed = Uuid::new_v4();
        let conflict = play.change(|m| m["payload"]["target"]["entity_id"] = json!(changed))?;
        assert!(
            play.change(|m| m["command_id"] = json!(Uuid::new_v4()))
                .is_err()
        );
        assert!(play.change(|m| m["payload"]["damage"] = json!(50)).is_err());

        c.write(&play).await?;
        let (_, first) = script.next(&c, id).await?;
        assert_eq!(first.round, Some(1));
        peer.send(Some(id), result(Status::Applied, None, None, 6)?)?;
        c.discard(&play).await?;
        assert_eq!((c.sequence(), c.view()?.revision), (3, 5));
        let mut later = sample("viewer_a")?;
        later.revision = 7;
        later.round = Some(2);
        peer.send(
            None,
            Body::StateUpdate(wire::StateUpdate {
                reason: "round_advanced".into(),
                snapshot: Box::new(later),
            }),
        )?;
        c.read("StateUpdate", None).await?;
        assert_eq!(c.view()?.round, Some(2));

        for (packet, expected) in [(&play, target), (&conflict, changed), (&play, target)] {
            c.write(packet).await?;
            let (_, cmd) = script.next(&c, id).await?;
            ensure!(
                cmd.round == Some(1)
                    && matches!(cmd.action,Action::PlayCard{card_instance_id,target}
                if card_instance_id==card && target.entity_id==expected),
                "original request was changed"
            );
            let body = if expected == target {
                result(
                    Status::Duplicate,
                    Some("DUPLICATE_COMMAND"),
                    Some(wire::Original {
                        status: Status::Applied,
                        code: None,
                        committed_revision: Some(6),
                    }),
                    7,
                )?
            } else {
                result(Status::Rejected, Some("COMMAND_ID_CONFLICT"), None, 7)?
            };
            peer.send(Some(id), body)?;
            let receipt = c.read("CommandResult", Some(id)).await?;
            if expected == target {
                assert_eq!(receipt["original"]["committed_revision"], 6);
                assert_eq!(receipt["status"], "duplicate");
            } else {
                assert_eq!(receipt["code"], "COMMAND_ID_CONFLICT");
            }
            assert_eq!(c.view()?.revision, 7);
        }
        c.disconnect();
        script.closed(&c).await?;
        let rows = export(script.finish().await?, "loss.json")?;
        let lost = rows.iter().find(|r| r["event"] == "discarded").unwrap();
        assert_eq!(lost["revision"], 6);
        assert_eq!(
            rows.iter()
                .filter(|r| r["event"] == "sent" && r["command"] == lost["command"])
                .count(),
            4
        );
        assert_eq!(
            rows.iter()
                .filter(|r| r["code"] == "COMMAND_ID_CONFLICT")
                .count(),
            1
        );
        Ok(())
    })
    .await?
}

#[tokio::test]
async fn two_writes_before_read_and_independent_pause_disconnect_fin() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut script = Script::start()?;
        let (mut a, pa) = script.admit(sample("viewer_a")?, None).await?;
        let (mut b, pb) = script
            .admit(sample("viewer_b")?, Some(a.view()?.room_id))
            .await?;
        s5_client::check_views(a.view()?, b.view()?)?;
        a.forbid_cards(b.view()?.self_hand.iter().map(|c| c.card_instance_id));
        b.forbid_cards(a.view()?.self_hand.iter().map(|c| c.card_instance_id));
        let shared = Uuid::new_v4();
        let one = a.prepare(shared, Intent::Sync)?;
        let two = a.prepare(Uuid::new_v4(), Intent::Sync)?;
        assert!(b.write(&one).await.is_err());
        a.write_pair(&one, &two).await?;
        // No server response is produced until both requests have arrived.
        for p in [&one, &two] {
            let (_, cmd) = script.next(&a, p.id()).await?;
            assert!(matches!(cmd.action, Action::SyncState {}));
        }
        let sync = |key| -> Result<Body> {
            Ok(Body::StateUpdate(wire::StateUpdate {
                reason: "sync".into(),
                snapshot: Box::new(sample(key)?),
            }))
        };
        pa.send(Some(shared), sync("viewer_a")?)?;
        pa.send(Some(two.id()), sync("viewer_a")?)?;
        let (_, other) = tokio::join!(a.pause_reads(Duration::from_millis(50)), async {
            b.send(shared, Intent::Sync).await?;
            script.next(&b, shared).await?;
            pb.send(Some(shared), sync("viewer_b")?)?;
            b.read("StateUpdate", Some(shared)).await?;
            Ok::<_, anyhow::Error>(())
        });
        other?;
        assert_eq!((a.sequence(), b.sequence()), (2, 3));
        for p in [&one, &two] {
            a.read("StateUpdate", Some(p.id())).await?;
        }
        a.disconnect();
        script.closed(&a).await?;
        let leave = Uuid::new_v4();
        b.send(leave, Intent::Leave).await?;
        let (_, cmd) = script.next(&b, leave).await?;
        assert!(matches!(cmd.action, Action::LeaveRoom {}));
        pb.send_and_finish(
            Some(leave),
            Body::LeaveRoomResult(wire::LeaveRoomResult {
                status: Status::Applied,
                code: None,
            }),
        )?;
        assert!(b.expect_fin().await.is_err());
        b.read("LeaveRoomResult", Some(leave)).await?;
        b.expect_fin().await?;
        script.closed(&b).await?;
        let rows = export(script.finish().await?, "isolation.json")?;
        let pos = |kind: &str| rows.iter().position(|r| r["event"] == kind).unwrap();
        assert!(pos("LeaveRoomResult") < pos("FIN"));
        assert!(pos("pause") < pos("resume"));
        assert_eq!(
            rows.iter().filter(|r| r["event"] == "Disconnected").count(),
            2
        );
        let shared_alias = &rows
            .iter()
            .find(|r| r["event"] == "StateUpdate" && r["connection"] == "C2")
            .unwrap()["command"];
        assert!(rows.iter().any(|r| r["event"] == "StateUpdate"
            && r["connection"] == "C1"
            && r["command"] == *shared_alias));
        Ok(())
    })
    .await?
}

fn lobby(revision: u64, generation: u32) -> Result<Snapshot> {
    let mut s = sample("viewer_a")?;
    s.phase = "Waiting".into();
    s.revision = revision;
    s.lobby_generation = generation;
    s.battle_id = None;
    s.round = None;
    s.self_hand.clear();
    s.public_log.clear();
    s.enemy = None;
    for player in &mut s.players {
        player.hand_count = 0;
        player.draw_count = 0;
        player.ready = false;
    }
    Ok(s)
}

#[tokio::test]
async fn lobby_and_battle_fields_follow_only_delivered_snapshots() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut script = Script::start()?;
        let (mut c, peer) = script.admit(lobby(3, 1)?, None).await?;
        assert!(c.prepare(Uuid::new_v4(), Intent::End).is_err());
        let mut ready = lobby(4, 1)?;
        for player in &mut ready.players {
            player.ready = true;
        }
        let mut terminal = sample("viewer_a")?;
        terminal.revision = 6;
        terminal.phase = "Victory".into();
        terminal.enemy.as_mut().unwrap().hp = 0;
        let battle = terminal.battle_id;
        for (intent, snapshot) in [
            (Intent::Ready(true), ready),
            (Intent::Start, sample("viewer_a")?),
            (Intent::End, terminal),
            (Intent::Restart, lobby(7, 2)?),
        ] {
            let id = Uuid::new_v4();
            c.send(id, intent).await?;
            let (_, cmd) = script.next(&c, id).await?;
            assert_eq!(cmd.room_id, Some(c.view()?.room_id));
            match cmd.action {
                Action::SetReady {
                    ready: true,
                    lobby_generation: 1,
                }
                | Action::StartBattle {
                    lobby_generation: 1,
                } => assert!(cmd.battle_id.is_none()),
                Action::EndTurn {} => assert_eq!((cmd.battle_id, cmd.round), (battle, Some(1))),
                Action::RestartBattle {} => assert_eq!((cmd.battle_id, cmd.round), (battle, None)),
                _ => anyhow::bail!("unexpected command or generation"),
            }
            peer.send(
                Some(id),
                Body::CommandResult(wire::CommandResult {
                    status: Status::Applied,
                    code: None,
                    original: None,
                    snapshot: Box::new(snapshot),
                    events: vec![],
                }),
            )?;
            c.read("CommandResult", Some(id)).await?;
        }
        let id = Uuid::new_v4();
        c.send(id, Intent::Ready(true)).await?;
        let (_, cmd) = script.next(&c, id).await?;
        ensure!(matches!(
            cmd.action,
            Action::SetReady {
                lobby_generation: 2,
                ..
            }
        ));
        assert_eq!((cmd.battle_id, cmd.round), (None, None));
        c.disconnect();
        script.closed(&c).await?;
        script.finish().await?;
        Ok(())
    })
    .await?
}

#[tokio::test]
async fn early_fin_with_an_outstanding_request_is_not_success() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut script = Script::start()?;
        let (mut c, peer) = script.admit(sample("viewer_a")?, None).await?;
        let a = c.prepare(Uuid::new_v4(), Intent::Sync)?;
        let b = c.prepare(Uuid::new_v4(), Intent::Sync)?;
        c.write_pair(&a, &b).await?;
        script.next(&c, a.id()).await?;
        script.next(&c, b.id()).await?;
        peer.send_and_finish(
            Some(a.id()),
            Body::StateUpdate(wire::StateUpdate {
                reason: "sync".into(),
                snapshot: Box::new(sample("viewer_a")?),
            }),
        )?;
        c.read("StateUpdate", Some(a.id())).await?;
        let error = c.read("StateUpdate", Some(b.id())).await.unwrap_err();
        assert_eq!(error.to_string(), "early FIN");
        assert_eq!(c.sequence(), 3);
        script.closed(&c).await?;
        script.finish().await?;
        Ok(())
    })
    .await?
}
