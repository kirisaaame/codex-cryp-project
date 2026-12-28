//! Each case runs C's unmodified RoomService behind the real QUIC transport.
//! The observer forwards every request and disconnect exactly once.
use anyhow::{Context, Result, ensure};
use s5_client::{Client, Clients, Intent, Observation, Packet, Trace, check_views};
use serde_json::{Value, json};
use sgl_protocol::{Request, Uuid};
use sgl_room::{Metrics, RoomConfig, RoomService};
use sgl_transport::{ConnectionContext, Handler, Peer, Server};
use std::{path::Path, time::Duration};
use tokio::{
    sync::oneshot,
    time::{sleep, timeout},
};

struct Observed(RoomService, Trace);
impl Handler for Observed {
    fn experiment(&self) -> Option<(&'static str, Uuid)> {
        self.0.experiment()
    }
    fn handle(&self, peer: &Peer, req: Request) {
        self.1
            .observe(peer.context(), Some(req.id()), Observation::HandlerCalled);
        self.0.handle(peer, req);
    }
    fn disconnected(&self, ctx: ConnectionContext) {
        self.1.observe(ctx, None, Observation::Disconnected);
        self.0.disconnected(ctx);
    }
}

struct Lab {
    clients: Clients,
    port: u16,
    service: RoomService,
    fixed: Option<Uuid>,
}

fn fixture(file: &str) -> Result<Value> {
    Ok(serde_json::from_slice(&std::fs::read(
        Path::new(env!("B14_FIXTURES")).join(file),
    )?)?)
}

fn metrics(stage: &str, m: Metrics) {
    println!(
        "b15_metrics={}",
        json!({"stage": stage, "rooms":m.rooms, "bindings":m.bindings,
        "ai_tasks":m.ai_tasks, "cache_entries":m.cache_entries, "enqueued":m.enqueued,
        "dequeued":m.dequeued,"decided":m.decided,"cleaned":m.cleaned})
    );
}

async fn run(case: u8) -> Result<()> {
    let certs = Path::new(env!("B14_CERTS"));
    let clients = Clients::new(certs)?;
    clients.trace.stream();
    let mut config = RoomConfig::default();
    let mut fixed = None;
    if case >= 3 {
        let state = fixture("F-NORMAL.json")?["state"].take();
        fixed = Some(serde_json::from_value(state["room_id"].clone())?);
        config = config.fixed(serde_json::from_value(state)?);
    }
    let server = Server::bind(0, certs, Duration::from_secs(30))?;
    let service = RoomService::spawn(config);
    let lab = Lab {
        clients,
        port: server.port(),
        service: service.clone(),
        fixed,
    };
    let (stop, stopped) = oneshot::channel();
    let observer = Observed(service.clone(), lab.clients.trace.clone());
    let task = tokio::spawn(server.serve(observer, async {
        stopped.await?;
        Ok(())
    }));
    metrics("initial", service.metrics());
    let result = timeout(Duration::from_secs(30), lab.exercise(case)).await;
    let _ = stop.send(());
    let server_result = timeout(Duration::from_secs(5), task).await;
    timeout(Duration::from_secs(5), service.shutdown()).await?;
    result.context("room case timeout")??;
    let stopped = server_result.context("transport stop timeout")?;
    stopped.context("transport task")??;
    let m = service.metrics();
    metrics("final", m);
    ensure!(
        m.rooms == 0
            && m.bindings == 0
            && m.ai_tasks == 0
            && m.cache_entries == 0
            && m.cleaned == if case == 3 { 2 } else { 1 }
            && m.enqueued == m.dequeued,
        "room resources remain"
    );
    let _rebound = Server::bind(lab.port, certs, Duration::from_secs(30))?;
    println!("b15_stopped=rebound");
    Ok(())
}

#[tokio::test]
async fn s5_01() -> Result<()> {
    run(1).await
}
#[tokio::test]
async fn s5_02() -> Result<()> {
    run(2).await
}
#[tokio::test]
async fn s5_03() -> Result<()> {
    run(3).await
}
#[tokio::test]
async fn s5_04() -> Result<()> {
    run(4).await
}

fn join(c: &Client, target: Option<Uuid>) -> Result<Packet> {
    c.prepare(
        Uuid::new_v4(),
        Intent::Join {
            name: "same",
            target,
        },
    )
}
async fn exchange(c: &mut Client, p: &Packet, kind: &str) -> Result<Value> {
    c.write(p).await?;
    c.read(kind, Some(p.id()))
        .await
        .with_context(|| format!("reading {kind}"))
}
async fn admit(c: &mut Client, target: Option<Uuid>) -> Result<Packet> {
    let p = join(c, target)?;
    let reply = exchange(c, &p, "JoinRoomResult").await?;
    ensure!(
        reply["status"] == "applied" && reply["player_id"] == json!(c.view()?.viewer_player_id),
        "admission"
    );
    Ok(p)
}
fn compare(a: &Client, b: &Client) -> Result<()> {
    ensure!(a.view()?.players.len() == 2, "seat count");
    check_views(a.view()?, b.view()?)
}
async fn sync(c: &mut Client) -> Result<()> {
    let view = serde_json::to_value(c.view()?)?;
    let p = c.prepare(Uuid::new_v4(), Intent::Sync)?;
    let reply = exchange(c, &p, "StateUpdate").await?;
    ensure!(reply["snapshot"] == view, "sync changed projection");
    Ok(())
}

async fn commit(
    c: &mut Client,
    other: &mut Client,
    id: Uuid,
    intent: Intent<'_>,
) -> Result<Packet> {
    let rev = c.view()?.revision + 1;
    let p = c.prepare(id, intent)?;
    let result = exchange(c, &p, "CommandResult").await?;
    ensure!(
        result["status"] == "applied" && c.view()?.revision == rev,
        "expected commit at revision {rev}"
    );
    let events = result["events"].as_array().context("missing events")?;
    ensure!(
        events.last().is_some_and(|e| e["node"] == "state_commit")
            && events
                .iter()
                .filter(|e| e["node"] == "state_commit")
                .count()
                == 1
            && events.iter().all(|e| e["command_id"] == json!(id)),
        "commit event binding"
    );
    other.read("StateUpdate", None).await.context("peer push")?;
    compare(c, other)?;
    Ok(p)
}
async fn act(c: &mut Client, other: &mut Client, intent: Intent<'_>) -> Result<()> {
    commit(c, other, Uuid::new_v4(), intent).await?;
    Ok(())
}
async fn attack(c: &mut Client, other: &mut Client) -> Result<Packet> {
    let s = c.view()?;
    let card = s
        .self_hand
        .iter()
        .find(|k| matches!(k.definition_id.as_str(), "spark_strike" | "heavy_pulse"))
        .context("missing attack")?
        .card_instance_id;
    let target = s.enemy.as_ref().context("missing enemy")?.entity_id;
    let p = commit(
        c,
        other,
        Uuid::new_v4(),
        Intent::Play {
            card,
            kind: "enemy",
            target,
        },
    )
    .await?;
    ensure!(
        !c.view()?
            .self_hand
            .iter()
            .any(|k| k.card_instance_id == card),
        "card still held"
    );
    Ok(p)
}

async fn leave(c: &mut Client) -> Result<()> {
    let p = c.prepare(Uuid::new_v4(), Intent::Leave)?;
    let reply = exchange(c, &p, "LeaveRoomResult").await?;
    ensure!(reply["status"] == "applied", "leave");
    c.expect_fin().await
}
impl Lab {
    async fn connect(&self) -> Result<Client> {
        self.clients.connect(self.port).await
    }

    async fn exercise(&self, case: u8) -> Result<()> {
        let mut a = self.connect().await?;
        let mut b = self.connect().await?;
        ensure!(
            a.context().server_instance_id == b.context().server_instance_id
                && a.context() != b.context(),
            "connection identity"
        );
        let create = admit(&mut a, self.fixed).await.context("first join")?;
        let room = a.view()?.room_id;
        if self.fixed.is_none() {
            ensure!(
                a.view()?.revision == 1 && a.view()?.host_player_id == a.view()?.viewer_player_id,
                "host"
            );
        } else {
            // Compare the first admission before the second player's push can replace it.
            let mut expected = fixture("snapshots.json")?["viewer_a"].take();
            expected["room_id"] = json!(room);
            ensure!(
                serde_json::to_value(a.view()?)? == expected,
                "first fixed admission"
            );
        }
        admit(&mut b, Some(room)).await.context("second join")?;
        let push = a.read("StateUpdate", None).await?;
        ensure!(push["reason"] == "joined", "expected join push");
        compare(&a, &b)?;
        if self.fixed.is_some() {
            let samples = fixture("snapshots.json")?;
            for (c, key) in [(&a, "viewer_a"), (&b, "viewer_b")] {
                let mut expected = samples[key].clone();
                expected["room_id"] = json!(room);
                ensure!(
                    serde_json::to_value(c.view()?)? == expected,
                    "fixture projection {key}"
                );
            }
        } else {
            ensure!(
                a.view()?
                    .players
                    .iter()
                    .all(|player| player.display_name == "same"),
                "same-name seats"
            );
        }
        match case {
            1 => self.battle(&mut a, &mut b).await?,
            2 => self.identity(&mut a, &mut b, &create).await?,
            3 => self.privacy(&mut a, &mut b).await?,
            4 => same_id(&mut a, &mut b).await?,
            _ => anyhow::bail!("unknown case"),
        }
        metrics("active", self.service.metrics());
        leave(&mut a).await.context("first leave")?;
        let update = b
            .read("StateUpdate", None)
            .await
            .context("peer departure")?;
        if case >= 3 {
            ensure!(
                update["reason"] == "aborted" && b.view()?.phase == "Aborted",
                "abort"
            );
            leave(&mut b).await?;
        } else {
            ensure!(update["reason"] == "closed", "closure");
            b.read("RoomClosed", None).await.context("room closed")?;
            b.expect_fin().await?;
        }
        // Let the natural transport callbacks arrive before stopping the listener.
        let count = if case == 1 || case == 3 { 3 } else { 2 };
        timeout(Duration::from_secs(5), async {
            loop {
                let trace = self.clients.trace.report();
                let closed = trace["observations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|r| r["event"] == "Disconnected")
                    .count();
                if closed >= count && self.service.metrics().rooms == 0 {
                    break;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .context("disconnect and cleanup")?;
        Ok(())
    }

    async fn battle(&self, a: &mut Client, b: &mut Client) -> Result<()> {
        let mut third = self.connect().await?;
        let p = join(&third, Some(a.view()?.room_id))?;
        let full = exchange(&mut third, &p, "JoinRoomResult").await?;
        ensure!(
            full["status"] == "rejected"
                && full["code"] == "ROOM_FULL"
                && full["snapshot"].is_null(),
            "third seat"
        );
        third.disconnect();
        act(a, b, Intent::Ready(true)).await.context("ready A")?;
        act(b, a, Intent::Ready(true)).await.context("ready B")?;
        act(a, b, Intent::Start).await.context("start battle")?;
        ensure!(
            a.view()?.round == Some(1) && a.view()?.phase == "PlayerPhase",
            "initial round"
        );
        let mut second = false;
        for _ in 0..7 {
            attack(a, b).await.context("attack A")?;
            if a.view()?.phase != "PlayerPhase" {
                break;
            }
            attack(b, a).await.context("attack B")?;
            if a.view()?.phase != "PlayerPhase" {
                break;
            }
            act(a, b, Intent::End).await?;
            act(b, a, Intent::End).await?;
            if a.view()?.round == Some(2) {
                sync(a).await?;
                sync(b).await?;
                second = true;
            }
            if a.view()?.phase != "PlayerPhase" {
                break;
            }
        }
        ensure!(
            second && matches!(a.view()?.phase.as_str(), "Victory" | "Defeat"),
            "round 2 or terminal state missing"
        );
        sync(a).await?;
        sync(b).await?;
        compare(a, b)
    }

    async fn identity(&self, a: &mut Client, b: &mut Client, create: &Packet) -> Result<()> {
        let view = serde_json::to_value(a.view()?)?;
        let replay = exchange(a, create, "JoinRoomResult").await?;
        ensure!(
            replay["status"] == "duplicate"
                && replay["code"] == "DUPLICATE_COMMAND"
                && replay["snapshot"] == view
                && replay["player_id"] == view["viewer_player_id"],
            "join replay"
        );
        let changed = create.change(|m| m["payload"]["display_name"] = json!("other"))?;
        for (p, code) in [
            (changed, "COMMAND_ID_CONFLICT"),
            (join(a, None)?, "ALREADY_JOINED"),
        ] {
            let r = exchange(a, &p, "JoinRoomResult").await?;
            ensure!(
                r["status"] == "rejected" && r["code"] == code && r["snapshot"].is_null(),
                "join rejection"
            );
        }
        ensure!(self.service.metrics().bindings == 2, "seat count changed");
        let good = b.prepare(Uuid::new_v4(), Intent::Sync)?;
        let bad = good.change(|m| m["server_instance_id"] = json!(Uuid::new_v4()))?;
        let before = self.service.metrics();
        let err = exchange(b, &bad, "ProtocolError").await?;
        ensure!(
            err["code"] == "INSTANCE_MISMATCH"
                && err["fatal"] == false
                && err["stage"] == "session"
                && self.service.metrics() == before,
            "wrong instance entered room"
        );
        let original = serde_json::to_value(b.view()?)?;
        ensure!(
            exchange(b, &good, "StateUpdate").await?["snapshot"] == original,
            "corrected sync"
        );
        sync(a).await?;
        compare(a, b)
    }

    async fn privacy(&self, a: &mut Client, b: &mut Client) -> Result<()> {
        a.forbid_cards(b.view()?.self_hand.iter().map(|k| k.card_instance_id));
        b.forbid_cards(a.view()?.self_hand.iter().map(|k| k.card_instance_id));
        let play = attack(a, b).await?;
        let original = serde_json::to_value(a.view()?)?;
        let retry = exchange(a, &play, "CommandResult").await?;
        ensure!(
            retry["status"] == "duplicate"
                && retry["snapshot"] == original
                && retry["original"]["committed_revision"] == 6,
            "play replay"
        );
        compare(a, b)?;
        let mut outsider = self.connect().await?;
        admit(&mut outsider, None).await?;
        let other_room = outsider.view()?.room_id;
        ensure!(other_room != a.view()?.room_id, "room collision");
        let foreign = a
            .prepare(Uuid::new_v4(), Intent::End)?
            .change(|m| m["room_id"] = json!(other_room))?;
        let err = exchange(a, &foreign, "ProtocolError").await?;
        ensure!(
            err["code"] == "NOT_ROOM_MEMBER" && err["fatal"] == false,
            "cross-room mutation"
        );
        sync(a).await?;
        sync(b).await?;
        sync(&mut outsider).await?;
        compare(a, b)?;
        leave(&mut outsider).await
    }
}

async fn same_id(a: &mut Client, b: &mut Client) -> Result<()> {
    let id = Uuid::new_v4();
    let start = a.view()?.public_log.len();
    commit(a, b, id, Intent::End).await?;
    let mid = a.view()?.public_log.len();
    ensure!(
        a.view()?.revision == 6
            && mid == start + 1
            && a.view()?.public_log[start].revision == 6
            && a.view()?.public_log[start].trace_id == id
            && a.view()?.public_log[start].actor_id == Some(a.view()?.viewer_player_id),
        "first action"
    );
    let previous = serde_json::to_value(&a.view()?.public_log)?;
    commit(b, a, id, Intent::End).await?;
    let s = b.view()?;
    ensure!(
        s.revision == 7
            && s.round == Some(2)
            && s.public_log.len() == mid + 4
            && serde_json::to_value(&s.public_log[..mid])? == previous
            && s.public_log[mid].actor_id == Some(s.viewer_player_id)
            && s.public_log[mid..]
                .iter()
                .all(|e| e.revision == 7 && e.trace_id == id),
        "round advance history"
    );
    Ok(())
}

// S5-12 companion to the browser Ctrl+C tests. Use the same shutdown order
// as the room CLI, then reuse the port and attempt to join the old room.
#[tokio::test]
async fn shutdown_restart() -> Result<()> {
    restart(false).await
}

#[tokio::test]
async fn s6_evidence() -> Result<()> {
    restart(true).await
}

async fn shutdown_notice(client: &mut Client) -> Result<()> {
    let view = serde_json::to_value(client.view()?)?;
    let notice = client.read("RoomClosed", None).await?;
    ensure!(
        notice["reason"] == "server_shutdown" && notice["snapshot"] == view,
        "invalid shutdown view"
    );
    client.expect_fin().await
}

// A five-card opening always has at least three one-cost attacks or guards.
// Choose from the delivered view only. No fixed deck or modified room config.
async fn two_plays(a: &mut Client, b: &mut Client) -> Result<()> {
    let battle = a.view()?.battle_id.context("no active battle")?;
    for _ in 0..2 {
        let view = a.view()?;
        let card = view
            .self_hand
            .iter()
            .find(|k| matches!(k.definition_id.as_str(), "spark_strike" | "iron_guard"))
            .context("missing playable card")?;
        let (kind, target) = if card.definition_id == "iron_guard" {
            ("self", view.viewer_player_id)
        } else {
            ("enemy", view.enemy.as_ref().context("no enemy")?.entity_id)
        };
        let card = card.card_instance_id;
        act(a, b, Intent::Play { card, kind, target }).await?;
        ensure!(
            a.view()?.battle_id == Some(battle)
                && !a
                    .view()?
                    .self_hand
                    .iter()
                    .any(|k| k.card_instance_id == card),
            "battle changed or card retained"
        );
    }
    Ok(())
}

async fn restart(capture: bool) -> Result<()> {
    timeout(Duration::from_secs(20), async {
        let certs = Path::new(env!("B14_CERTS"));
        let mut port = 0;
        let mut previous = None;
        for generation in 0..2 {
            let clients = Clients::new(certs)?;
            if capture {
                println!("b16_generation={generation} run={}", std::env::var("B16_RUN")?);
                clients.trace.stream();
            }
            let server = Server::bind(port, certs, Duration::from_secs(30))?;
            port = server.port();
            let service = RoomService::spawn(RoomConfig::default());
            if capture {
                metrics("initial", service.metrics());
            }
            let observer = Observed(service.clone(), clients.trace.clone());
            let shutdown = service.clone();
            let (stop, stopped) = oneshot::channel();
            let task = tokio::spawn(server.serve(observer, async move {
                stopped.await?;
                shutdown.shutdown().await;
                Ok(())
            }));
            let mut a = clients.connect(port).await?;
            let instance = a.context().server_instance_id;
            let expected = if let Some((old_instance, old_room)) = previous {
                ensure!(instance != old_instance, "instance reused");
                let request = join(&a, Some(old_room))?;
                let reply = exchange(&mut a, &request, "JoinRoomResult").await?;
                ensure!(reply["status"] == "rejected" && reply["code"] == "ROOM_NOT_FOUND"
                    && reply["snapshot"].is_null(), "old room restored");
                admit(&mut a, None).await?;
                ensure!(a.view()?.room_id != old_room, "old room reused");
                if capture {
                    metrics("active", service.metrics());
                    stop.send(()).expect("running service");
                    shutdown_notice(&mut a).await?;
                } else {
                    a.disconnect();
                    timeout(Duration::from_secs(5), async {
                        while service.metrics().cleaned != 1 {
                            sleep(Duration::from_millis(10)).await;
                        }
                    }).await.context("lost peer cleanup")?;
                    ensure!(service.metrics().bindings == 0 && service.metrics().rooms == 0,
                        "disconnect left resources");
                    stop.send(()).expect("running service");
                }
                1
            } else {
                admit(&mut a, None).await?;
                let room = a.view()?.room_id;
                let mut b = clients.connect(port).await?;
                admit(&mut b, Some(room)).await?;
                a.read("StateUpdate", None).await?;
                act(&mut a, &mut b, Intent::Ready(true)).await?;
                act(&mut b, &mut a, Intent::Ready(true)).await?;
                act(&mut a, &mut b, Intent::Start).await?;
                if capture {
                    two_plays(&mut a, &mut b).await?;
                    metrics("active", service.metrics());
                }
                let m = service.metrics();
                ensure!(m.rooms == 1 && m.bindings == 2 && m.cache_entries > 0, "inactive battle");
                previous = Some((instance, room));
                stop.send(()).expect("running service");
                for client in [&mut a, &mut b] {
                    shutdown_notice(client).await?;
                }
                2
            };
            task.await??;
            service.shutdown().await;
            let report = clients.trace.report();
            let rows = report["observations"].as_array().unwrap();
            let callbacks: Vec<_> = rows.iter().filter(|row| row["event"] == "Disconnected").collect();
            ensure!(callbacks.len() == expected, "unexpected callback count");
            for i in 1..=expected {
                let alias = format!("C{i}");
                ensure!(callbacks.iter().any(|row| row["connection"] == alias), "missing callback");
            }
            let m = service.metrics();
            if capture {
                metrics("final", m);
                clients.trace.pipe_links();
            }
            ensure!(m.rooms == 0 && m.bindings == 0 && m.ai_tasks == 0 && m.cache_entries == 0,
                "resources after shutdown");
            println!("b15_shutdown generation={generation} callbacks={} rooms={} bindings={} ai_tasks={} cache_entries={}",
                callbacks.len(), m.rooms, m.bindings, m.ai_tasks, m.cache_entries);
        }
        Ok(())
    }).await?
}
