//! A's S5 integration tests. Use the external room checkout over loopback WebTransport.
#[cfg(feature = "chat-actor")]
mod chat_actor;
#[cfg(feature = "chat-pressure")]
mod chat_pressure;
mod lifecycle;
mod pressure;
mod wire;
use anyhow::{Context, Result, ensure};
use s5_client::{Client, Clients, Intent, Packet, check_views};
use serde_json::{Value, json};
use sgl_protocol::{Request, Uuid};
use sgl_room::{RoomConfig, RoomService};
use sgl_transport::{ConnectionContext, Handler, Peer, Server};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::oneshot,
    time::{sleep, timeout},
};

#[derive(Default)]
struct Log {
    commands: Vec<Uuid>,
    closed: Vec<ConnectionContext>,
    peers: std::collections::HashMap<Uuid, Peer>,
    hold: Vec<Uuid>,
    pending: Vec<(Peer, Request)>,
    delay_close: Option<ConnectionContext>,
}

struct Tap(RoomService, Arc<Mutex<Log>>);
impl Handler for Tap {
    fn experiment(&self) -> Option<(&'static str, Uuid)> {
        self.0.experiment()
    }
    fn handle(&self, peer: &Peer, req: Request) {
        let id = req.id();
        {
            let mut log = self.1.lock().unwrap();
            log.commands.push(id);
            log.peers.insert(peer.context().connection_id, peer.clone());
            if log.hold.contains(&id) {
                log.pending.push((peer.clone(), req));
                return;
            }
        }
        self.0.handle(peer, req);
    }
    fn disconnected(&self, ctx: ConnectionContext) {
        let delay = {
            let mut log = self.1.lock().unwrap();
            log.closed.push(ctx);
            log.delay_close == Some(ctx)
        };
        if !delay {
            self.0.disconnected(ctx);
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Case {
    Resend,
    Lost,
    DropFixed,
    DropLive,
    Reject,
    Card,
    Victory,
    Turn,
}
struct Lab {
    clients: Clients,
    room: Option<Uuid>,
    port: u16,
    log: Arc<Mutex<Log>>,
    service: RoomService,
}

fn fixture(name: &str) -> Result<Value> {
    let file = Path::new(env!("A_S5_FIXTURES")).join(name);
    Ok(serde_json::from_slice(&std::fs::read(file)?)?)
}

async fn run(case: Case, replay: Option<bool>) -> Result<bool> {
    let mut config = RoomConfig::default();
    let mut room = None;
    if case != Case::DropLive {
        let name = if case == Case::Victory {
            "F-WIN.json"
        } else {
            "F-NORMAL.json"
        };
        (config, room) = fixed(name)?;
    }
    serve(config, room, 0, async |lab| {
        lab.exercise(case, replay).await
    })
    .await
}

async fn serve<T>(
    config: RoomConfig,
    room: Option<Uuid>,
    port: u16,
    exercise: impl AsyncFnOnce(&Lab) -> Result<T>,
) -> Result<T> {
    serve_once(config, room, port, true, exercise).await
}

async fn serve_once<T>(
    config: RoomConfig,
    room: Option<Uuid>,
    port: u16,
    check_rebind: bool,
    exercise: impl AsyncFnOnce(&Lab) -> Result<T>,
) -> Result<T> {
    let certs = Path::new(env!("A_S5_CERTS"));
    let server = Server::bind(port, certs, Duration::from_secs(30))?;
    let lab = Lab {
        clients: Clients::new(certs)?,
        room,
        port: server.port(),
        log: Arc::default(),
        service: RoomService::spawn(config),
    };
    let (stop, stopped) = oneshot::channel();
    let tap = Tap(lab.service.clone(), lab.log.clone());
    let task = tokio::spawn(server.serve(tap, async {
        stopped.await?;
        Ok(())
    }));
    let result = timeout(Duration::from_secs(24), exercise(&lab)).await;
    let _ = stop.send(());
    let stopped = timeout(Duration::from_secs(5), task).await;
    timeout(Duration::from_secs(3), lab.service.shutdown()).await?;
    let server_result = stopped
        .context("transport shutdown")?
        .context("server task")?;
    server_result?;
    let verdict = result.context("case timeout")?;
    if check_rebind {
        let _rebound = Server::bind(lab.port, certs, Duration::from_secs(30))?;
    }
    verdict
}

async fn rpc(c: &mut Client, p: &Packet, kind: &str) -> Result<Value> {
    c.write(p).await?;
    c.read(kind, Some(p.id())).await
}
async fn join(c: &mut Client, target: Option<Uuid>) -> Result<Value> {
    let p = c.prepare(
        Uuid::new_v4(),
        Intent::Join {
            name: "same",
            target,
        },
    )?;
    rpc(c, &p, "JoinRoomResult").await
}
fn same(c: &Client) -> Result<Value> {
    Ok(serde_json::to_value(c.view()?)?)
}
async fn sync(c: &mut Client) -> Result<()> {
    let before = same(c)?;
    let p = c.prepare(Uuid::new_v4(), Intent::Sync)?;
    let result = rpc(c, &p, "StateUpdate").await?;
    ensure!(result["snapshot"] == before, "extra push or changed state");
    Ok(())
}
fn play(c: &Client, name: &str) -> Result<Packet> {
    let s = c.view()?;
    let card = s
        .self_hand
        .iter()
        .find(|k| k.definition_id == name)
        .context("fixture card missing")?;
    let enemy = s.enemy.as_ref().context("enemy")?.entity_id;
    c.prepare(
        Uuid::new_v4(),
        Intent::Play {
            card: card.card_instance_id,
            kind: "enemy",
            target: enemy,
        },
    )
}
fn check(r: &Value, status: &str, code: Option<&str>, rev: u64) -> Result<()> {
    ensure!(
        r["status"] == status && r["code"] == json!(code) && r["snapshot"]["revision"] == rev,
        "expected {status}/{code:?} at {rev}, got {}/{}/{}",
        r["status"],
        r["code"],
        r["snapshot"]["revision"]
    );
    let commits = r["events"]
        .as_array()
        .context("events")?
        .iter()
        .filter(|e| e["node"] == "state_commit")
        .count();
    ensure!(
        commits == usize::from(status == "applied"),
        "wrong commit count"
    );
    Ok(())
}
async fn apply(c: &mut Client, other: &mut Client, p: &Packet) -> Result<()> {
    let rev = c.view()?.revision + 1;
    check(&rpc(c, p, "CommandResult").await?, "applied", None, rev)?;
    other.read("StateUpdate", None).await?;
    check_views(c.view()?, other.view()?)
}
async fn action(c: &mut Client, other: &mut Client, intent: Intent<'_>) -> Result<()> {
    let p = c.prepare(Uuid::new_v4(), intent)?;
    apply(c, other, &p).await
}
async fn unchanged(c: &mut Client, p: &Packet, code: &str, original: Value) -> Result<()> {
    let view = same(c)?;
    let r = rpc(c, p, "CommandResult").await?;
    let status = if original.is_null() {
        "rejected"
    } else {
        "duplicate"
    };
    check(&r, status, Some(code), c.view()?.revision)?;
    ensure!(
        r["original"] == original && r["snapshot"] == view,
        "verdict or state changed: {code}"
    );
    Ok(())
}
async fn duplicate(c: &mut Client, p: &Packet) -> Result<()> {
    unchanged(
        c,
        p,
        "DUPLICATE_COMMAND",
        json!({"status":"applied","code":null,"committed_revision":6}),
    )
    .await
}
fn spark_once(a: &Client) -> Result<()> {
    let s = a.view()?;
    let owner = s
        .players
        .iter()
        .find(|p| p.player_id == s.viewer_player_id)
        .context("owner")?;
    ensure!(
        s.revision == 6
            && s.enemy.as_ref().context("enemy")?.hp == 54
            && owner.energy == 2
            && owner.hand_count == 4
            && owner.discard_count == 1
            && s.self_hand.len() == 4
            && s.self_hand
                .iter()
                .all(|k| k.definition_id != "spark_strike"),
        "V-01 state"
    );
    Ok(())
}

impl Lab {
    async fn exercise(&self, case: Case, replay: Option<bool>) -> Result<bool> {
        let (mut a, mut b) = self.pair().await?;
        if self.room.is_none() {
            start(&mut a, &mut b).await?;
        }
        ensure!(a.view()?.revision == 5 && a.view()?.round == Some(1));
        let mut first = true;
        let mut admission = Ok(());
        match case {
            Case::Resend => self.resend(&mut a, &mut b).await?,
            Case::Lost => lost(&mut a, &mut b).await?,
            Case::DropFixed | Case::DropLive => admission = self.dropped(&mut a, &mut b).await,
            Case::Reject => reject(&mut a, &mut b).await?,
            _ => first = self.race(case, &mut a, &mut b, replay).await?,
        }
        let dropped = matches!(case, Case::DropFixed | Case::DropLive);
        if !dropped {
            sync(&mut a).await?;
            sync(&mut b).await?;
            check_views(a.view()?, b.view()?)?;
            a.disconnect();
        }
        b.disconnect();
        let n = if dropped { 3 } else { 2 };
        self.finish(n, 1, 0).await?;
        admission?;
        Ok(first)
    }

    async fn resend(&self, a: &mut Client, b: &mut Client) -> Result<()> {
        let original = play(a, "spark_strike")?;
        let altered =
            original.change(|m| m["payload"]["target"]["entity_id"] = json!(Uuid::new_v4()))?;
        let reordered = original.reordered()?;
        let seq = b.sequence();
        apply(a, b, &original).await?;
        spark_once(a)?;
        let cache = self.service.metrics().cache_entries;
        for _ in 0..21 {
            sleep(Duration::from_millis(60)).await;
            duplicate(a, &original).await?;
        }
        duplicate(a, &reordered).await?;
        unchanged(a, &altered, "COMMAND_ID_CONFLICT", Value::Null).await?;
        duplicate(a, &original).await?;
        spark_once(a)?;
        ensure!(
            cache == 1 && self.service.metrics().cache_entries == cache && b.sequence() == seq + 1
        );
        println!("a_result=applied=1 duplicate=23 conflict=1 pushes=1 REV=6");
        Ok(())
    }
    async fn dropped(&self, a: &mut Client, b: &mut Client) -> Result<()> {
        let name = if a
            .view()?
            .self_hand
            .iter()
            .any(|k| k.definition_id == "spark_strike")
        {
            "spark_strike"
        } else {
            "heavy_pulse"
        };
        let p = play(a, name)?;
        a.write(&p).await?;
        // The peer's push proves the transaction committed. A never reads the receipt.
        b.read("StateUpdate", None).await?;
        ensure!(b.view()?.revision == 6);
        let old = a.view()?.viewer_player_id;
        a.disconnect();
        let push = b.read("StateUpdate", None).await?;
        ensure!(
            push["reason"] == "aborted" && b.view()?.phase == "Aborted" && b.view()?.revision == 7
        );
        let mut new = self.clients.connect(self.port).await?;
        ensure!(
            new.context().server_instance_id == a.context().server_instance_id
                && new.context().connection_id != a.context().connection_id
        );
        let r = join(&mut new, Some(b.view()?.room_id)).await?;
        let rebound = r["player_id"] == json!(old);
        let old_view =
            r["snapshot"]["viewer_player_id"] == json!(old) && r["snapshot"]["phase"] == "Aborted";
        let mut recovered = false;
        if rebound {
            let original = new.prepare(
                p.id(),
                Intent::Play {
                    card: a
                        .view()?
                        .self_hand
                        .iter()
                        .find(|k| k.definition_id == name)
                        .context("missing card")?
                        .card_instance_id,
                    kind: "enemy",
                    target: a.view()?.enemy.as_ref().context("enemy")?.entity_id,
                },
            )?;
            let result = rpc(&mut new, &original, "CommandResult").await?;
            recovered = result["status"] == "duplicate"
                && result["code"] == "DUPLICATE_COMMAND"
                && result["original"]["status"] == "applied"
                && result["original"]["committed_revision"] == 6;
        }
        println!(
            "a_result=join={} code={} old_seat={rebound} old_view={old_view} recovered_verdict={recovered}",
            r["status"], r["code"]
        );
        new.disconnect();
        ensure!(
            r["status"] == "rejected" && r["snapshot"].is_null() && !rebound && !recovered,
            "new connection admitted to Aborted room: old_seat={rebound} recovered_verdict={recovered}"
        );
        sync(b).await?;
        Ok(())
    }
}

async fn lost(a: &mut Client, b: &mut Client) -> Result<()> {
    let p = play(a, "spark_strike")?;
    a.write(&p).await?;
    a.discard(&p).await?;
    b.read("StateUpdate", None).await?;
    ensure!(a.view()?.revision == 5 && b.view()?.revision == 6);
    action(b, a, Intent::End).await?;
    ensure!(a.view()?.revision == 7);
    duplicate(a, &p).await?;
    let s = a.view()?;
    ensure!(
        s.players[0].energy == 2
            && s.self_hand.len() == 4
            && s.enemy.as_ref().context("enemy")?.hp == 54
    );
    println!("a_result=discarded=1 original=applied@6 current=7");
    Ok(())
}
async fn reject(a: &mut Client, b: &mut Client) -> Result<()> {
    let heavy = play(a, "heavy_pulse")?;
    apply(a, b, &heavy).await?;
    let guard = a
        .view()?
        .self_hand
        .iter()
        .find(|k| k.definition_id == "iron_guard")
        .context("guard")?;
    let shield = a.prepare(
        Uuid::new_v4(),
        Intent::Play {
            card: guard.card_instance_id,
            kind: "self",
            target: a.view()?.viewer_player_id,
        },
    )?;
    apply(a, b, &shield).await?;
    ensure!(a.view()?.players[0].energy == 0);
    let rejected = play(a, "spark_strike")?;
    let fresh = play(a, "spark_strike")?;
    unchanged(a, &rejected, "INSUFFICIENT_ENERGY", Value::Null).await?;
    action(a, b, Intent::End).await?;
    action(b, a, Intent::End).await?;
    ensure!(
        a.view()?.round == Some(2) && a.view()?.revision == 9 && a.view()?.players[0].energy == 3
    );
    unchanged(
        a,
        &rejected,
        "DUPLICATE_COMMAND",
        json!({"status":"rejected","code":"INSUFFICIENT_ENERGY","committed_revision":null}),
    )
    .await?;
    unchanged(a, &fresh, "ROUND_MISMATCH", Value::Null).await?;
    println!("a_result=original=INSUFFICIENT_ENERGY@null retry=duplicate new=ROUND_MISMATCH REV=9");
    Ok(())
}
impl Lab {
    async fn race(
        &self,
        case: Case,
        a: &mut Client,
        b: &mut Client,
        replay: Option<bool>,
    ) -> Result<bool> {
        // Write both requests before reading either response. The wrapper observes the
        // synchronous handoff. The launcher cross-checks the actual dequeue log.
        let packet = |c: &Client| {
            if case == Case::Turn {
                c.prepare(Uuid::new_v4(), Intent::End)
            } else {
                play(c, "spark_strike")
            }
        };
        let x = packet(a)?;
        let y = packet(if case == Case::Card { a } else { b })?;
        let offset = self.log.lock().unwrap().commands.len();
        let first = if let Some(first) = replay {
            first
        } else {
            if case == Case::Card {
                a.write_pair(&x, &y).await?;
            } else if case == Case::Victory {
                tokio::try_join!(b.write(&y), a.write(&x))?;
            } else {
                tokio::try_join!(a.write(&x), b.write(&y))?;
            }
            timeout(Duration::from_secs(3), async {
                while self.log.lock().unwrap().commands.len() < offset + 2 {
                    tokio::task::yield_now().await;
                }
            })
            .await?;
            self.log.lock().unwrap().commands[offset] == x.id()
        };
        let (actor, other, p, q) = if first {
            (a, b, &x, &y)
        } else {
            (b, a, &y, &x)
        };
        println!("a_pair={},{}", p.id(), q.id());
        if replay.is_some() {
            actor.write(p).await?;
        }
        check(
            &actor.read("CommandResult", Some(p.id())).await?,
            "applied",
            None,
            6,
        )?;
        other.read("StateUpdate", None).await?;
        check_views(actor.view()?, other.view()?)?;
        match case {
            Case::Card => {
                ensure!(first);
                let before = same(actor)?;
                if replay.is_some() {
                    actor.write(q).await?;
                }
                check(
                    &actor.read("CommandResult", Some(q.id())).await?,
                    "rejected",
                    Some("CARD_NOT_OWNED"),
                    6,
                )?;
                ensure!(same(actor)? == before);
                spark_once(actor)?;
            }
            Case::Victory => {
                let before = same(other)?;
                if replay.is_some() {
                    other.write(q).await?;
                }
                check(
                    &other.read("CommandResult", Some(q.id())).await?,
                    "rejected",
                    Some("INVALID_PHASE"),
                    6,
                )?;
                let s = actor.view()?;
                ensure!(
                    same(other)? == before
                        && s.phase == "Victory"
                        && s.enemy.as_ref().context("enemy")?.hp == 0
                        && s.self_hand.len() == 4
                        && other.view()?.self_hand.len() == 5
                );
            }
            Case::Turn => {
                if replay.is_some() {
                    other.write(q).await?;
                }
                check(
                    &other.read("CommandResult", Some(q.id())).await?,
                    "applied",
                    None,
                    7,
                )?;
                actor.read("StateUpdate", None).await?;
                let s = actor.view()?;
                let count = |kind: &str| {
                    s.public_log
                        .iter()
                        .filter(|e| e.revision == 7 && e.kind == kind && e.trace_id == q.id())
                        .count()
                };
                ensure!(
                    s.round == Some(2)
                        && s.revision == 7
                        && count("end_turn") == 1
                        && count("enemy_action") == 2
                        && count("round_started") == 1,
                    "expected one enemy phase and one new round"
                );
                ensure!(
                    s.public_log
                        .iter()
                        .filter(|e| e.revision == 6 && e.trace_id == p.id() && e.kind == "end_turn")
                        .count()
                        == 1
                );
            }
            _ => unreachable!(),
        }
        println!(
            "a_result=first={} replay={} REV={} phase={}",
            if first { "A" } else { "B" },
            replay.is_some(),
            actor.view()?.revision,
            actor.view()?.phase
        );
        Ok(first)
    }
}
async fn concurrent(case: Case) -> Result<()> {
    let first = run(case, None).await?;
    run(case, Some(first)).await?;
    Ok(())
}
#[tokio::test]
async fn s5_05_resend() -> Result<()> {
    run(Case::Resend, None).await.map(|_| ())
}
#[tokio::test]
async fn s5_06_lost() -> Result<()> {
    run(Case::Lost, None).await.map(|_| ())
}
#[tokio::test]
async fn s5_06_fixed_disconnect() -> Result<()> {
    run(Case::DropFixed, None).await.map(|_| ())
}
#[tokio::test]
async fn s5_06_live_disconnect() -> Result<()> {
    run(Case::DropLive, None).await.map(|_| ())
}
#[tokio::test]
async fn s5_07_reject() -> Result<()> {
    run(Case::Reject, None).await.map(|_| ())
}
#[tokio::test]
async fn s5_08_card() -> Result<()> {
    concurrent(Case::Card).await
}
#[tokio::test]
async fn s5_08_victory() -> Result<()> {
    concurrent(Case::Victory).await
}
#[tokio::test]
async fn s5_08_turn() -> Result<()> {
    concurrent(Case::Turn).await
}

impl Lab {
    async fn finish(&self, n: usize, rooms: u64, busy: usize) -> Result<()> {
        timeout(Duration::from_secs(3), async {
            while self.log.lock().unwrap().closed.len() < n || self.service.metrics().rooms != 0 {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .context("disconnect cleanup")?;
        let log = self.log.lock().unwrap();
        let m = self.service.metrics();
        ensure!(
            log.closed.len() == n
                && log
                    .closed
                    .iter()
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    == n
        );
        ensure!(
            m.rooms == 0
                && m.bindings == 0
                && m.cache_entries == 0
                && m.ai_tasks == 0
                && m.cleaned == rooms
        );
        ensure!(m.enqueued == m.dequeued && m.enqueued as usize + busy == log.commands.len());
        println!(
            "a_result=dequeued={} decided={} closed={n} cleaned={rooms}",
            m.dequeued, m.decided
        );
        Ok(())
    }
    fn peer(&self, c: &Client) -> Peer {
        self.log.lock().unwrap().peers[&c.context().connection_id].clone()
    }
    // Gate already validated requests outside the room actor. Tests decide when to release them.
    async fn held(&self, count: usize) -> Result<Vec<(Peer, Request)>> {
        timeout(Duration::from_secs(3), async {
            while self.log.lock().unwrap().pending.len() < count {
                sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .context("held requests")?;
        let mut log = self.log.lock().unwrap();
        log.hold.clear();
        Ok(std::mem::take(&mut log.pending))
    }
    async fn closed(&self, ctx: ConnectionContext) -> Result<()> {
        timeout(Duration::from_secs(3), async {
            while !self.log.lock().unwrap().closed.contains(&ctx) {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .context("disconnect callback")
    }
    async fn pair(&self) -> Result<(Client, Client)> {
        let mut a = self.clients.connect(self.port).await?;
        let mut b = self.clients.connect(self.port).await?;
        ensure!(
            a.context() != b.context()
                && a.context().server_instance_id == b.context().server_instance_id
        );
        ensure!(join(&mut a, self.room).await?["status"] == "applied");
        let room = a.view()?.room_id;
        ensure!(join(&mut b, Some(room)).await?["status"] == "applied");
        ensure!(a.read("StateUpdate", None).await?["reason"] == "joined");
        check_views(a.view()?, b.view()?)?;
        Ok((a, b))
    }
}
fn fixed(name: &str) -> Result<(RoomConfig, Option<Uuid>)> {
    let state = fixture(name)?["state"].take();
    let id = serde_json::from_value(state["room_id"].clone())?;
    Ok((
        RoomConfig::default().fixed(serde_json::from_value(state)?),
        Some(id),
    ))
}
async fn start(a: &mut Client, b: &mut Client) -> Result<Packet> {
    action(a, b, Intent::Ready(true)).await?;
    action(b, a, Intent::Ready(true)).await?;
    let start = a.prepare(Uuid::new_v4(), Intent::Start)?;
    apply(a, b, &start).await?;
    ensure!(a.view()?.phase == "PlayerPhase" && a.view()?.round == Some(1));
    Ok(start)
}
fn attack(c: &Client) -> Result<Packet> {
    let name = if c
        .view()?
        .self_hand
        .iter()
        .any(|k| k.definition_id == "spark_strike")
    {
        "spark_strike"
    } else {
        "heavy_pulse"
    };
    play(c, name)
}
async fn leave(c: &mut Client) -> Result<()> {
    let p = c.prepare(Uuid::new_v4(), Intent::Leave)?;
    ensure!(rpc(c, &p, "LeaveRoomResult").await?["status"] == "applied");
    c.expect_fin().await
}
