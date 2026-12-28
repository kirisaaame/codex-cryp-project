//! Lobby generations, disconnects, restarts, budgets and terminal states.
use super::*;
use sgl_transport::SendError;

async fn replay(c: &mut Client, p: &Packet, rev: u64) -> Result<()> {
    unchanged(
        c,
        p,
        "DUPLICATE_COMMAND",
        json!({"status":"applied","code":null,"committed_revision":rev}),
    )
    .await
}

async fn restart(a: &mut Client, b: &mut Client) -> Result<Packet> {
    let generation = a.view()?.lobby_generation;
    let restart = a.prepare(Uuid::new_v4(), Intent::Restart)?;
    apply(a, b, &restart).await?;
    let s = a.view()?;
    ensure!(
        s.phase == "Waiting"
            && s.lobby_generation == generation + 1
            && s.battle_id.is_none()
            && s.round.is_none()
            && s.enemy.is_none()
            && s.players.iter().all(|p| !p.ready)
            && s.self_hand.is_empty()
            && b.view()?.self_hand.is_empty()
    );
    Ok(restart)
}

#[tokio::test]
async fn s5_09_lobby() -> Result<()> {
    serve(RoomConfig::default(), None, 0, async |lab| {
        let (mut a, mut b) = lab.pair().await?;
        let ready = a.prepare(Uuid::new_v4(), Intent::Ready(true))?;
        apply(&mut a, &mut b, &ready).await?;
        replay(&mut a, &ready, 3).await?;
        ensure!(lab.service.metrics().cache_entries == 1);
        let again = a.prepare(Uuid::new_v4(), Intent::Ready(true))?;
        let before = same(&a)?;
        check(
            &rpc(&mut a, &again, "CommandResult").await?,
            "noop",
            None,
            3,
        )?;
        ensure!(same(&a)? == before && lab.service.metrics().cache_entries == 2);
        action(&mut b, &mut a, Intent::Ready(true)).await?;
        let begin = a.prepare(Uuid::new_v4(), Intent::Start)?;
        apply(&mut a, &mut b, &begin).await?;
        let battle = a.view()?.battle_id.context("battle")?;
        replay(&mut a, &begin, 5).await?;
        ensure!(lab.service.metrics().cache_entries == 4);
        for _ in 0..7 {
            if a.view()?.phase != "PlayerPhase" {
                break;
            }
            let p = attack(&a)?;
            apply(&mut a, &mut b, &p).await?;
            if a.view()?.phase != "PlayerPhase" {
                break;
            }
            let q = attack(&b)?;
            apply(&mut b, &mut a, &q).await?;
            if a.view()?.phase != "PlayerPhase" {
                break;
            }
            action(&mut a, &mut b, Intent::End).await?;
            action(&mut b, &mut a, Intent::End).await?;
        }
        ensure!(matches!(a.view()?.phase.as_str(), "Victory" | "Defeat"));
        let reset = restart(&mut a, &mut b).await?;
        let rev = a.view()?.revision;
        replay(&mut a, &reset, rev).await?;
        start(&mut a, &mut b).await?;
        ensure!(
            a.view()?.battle_id.is_some_and(|id| id != battle) && a.view()?.lobby_generation == 2
        );
        let cache = lab.service.metrics().cache_entries;
        for (p, code) in [
            (&begin, "LOBBY_MISMATCH"),
            (&reset, "BATTLE_MISMATCH"),
            (&ready, "LOBBY_MISMATCH"),
        ] {
            unchanged(&mut a, p, code, Value::Null).await?;
        }
        sync(&mut a).await?;
        sync(&mut b).await?;
        ensure!(lab.service.metrics().cache_entries == cache && a.view()?.revision == rev + 3);
        println!("a_result=generation=2 stale=3 cache={cache}");
        a.disconnect();
        b.disconnect();
        lab.finish(2, 1, 0).await
    })
    .await
}

#[tokio::test]
async fn s5_10_late_join() -> Result<()> {
    serve(RoomConfig::default(), None, 0, async |lab| {
        let mut host = lab.clients.connect(lab.port).await?;
        join(&mut host, None).await?;
        let room = host.view()?.room_id;
        let mut old = lab.clients.connect(lab.port).await?;
        let p = old.prepare(
            Uuid::new_v4(),
            Intent::Join {
                name: "same",
                target: Some(room),
            },
        )?;
        {
            let mut log = lab.log.lock().unwrap();
            log.hold.push(p.id());
            log.delay_close = Some(old.context());
        }
        old.write(&p).await?;
        let (stale, req) = lab.held(1).await?.pop().context("join")?;
        old.disconnect();
        lab.closed(old.context()).await?;
        ensure!(matches!(stale.mark_joined(), Err(SendError::Closed)));
        // The real admission now sees a closed peer. Sync is a FIFO barrier.
        lab.service.handle(&stale, req);
        sync(&mut host).await?;
        ensure!(lab.service.metrics().bindings == 1 && host.view()?.players.len() == 1);
        let mut new = lab.clients.connect(lab.port).await?;
        ensure!(new.context().connection_id != old.context().connection_id);
        ensure!(join(&mut new, Some(room)).await?["status"] == "applied");
        host.read("StateUpdate", None).await?;
        lab.service.disconnected(old.context());
        sync(&mut new).await?;
        sync(&mut host).await?;
        check_views(host.view()?, new.view()?)?;
        ensure!(lab.service.metrics().bindings == 2 && new.view()?.revision == 2);
        println!("a_result=mark_joined=Closed replacement=live delayed_cleanup=1");
        new.disconnect();
        host.disconnect();
        lab.finish(3, 1, 0).await
    })
    .await
}

#[tokio::test]
async fn s5_11_isolation() -> Result<()> {
    serve(RoomConfig::default(), None, 0, async |lab| {
        let (mut a, mut b) = lab.pair().await?;
        let (mut c, mut d) = lab.pair().await?;
        ensure!(a.view()?.room_id != c.view()?.room_id);
        start(&mut a, &mut b).await?;
        let begin = start(&mut c, &mut d).await?;
        let play = attack(&b)?;
        let cache = lab.service.metrics().cache_entries;
        a.disconnect();
        let abort = b.read("StateUpdate", None).await?;
        ensure!(
            abort["reason"] == "aborted" && b.view()?.phase == "Aborted" && b.view()?.revision == 6
        );
        ensure!(lab.service.metrics().cache_entries == cache);
        unchanged(&mut b, &play, "INVALID_PHASE", Value::Null).await?;
        let cache = lab.service.metrics().cache_entries;
        sync(&mut c).await?;
        sync(&mut d).await?;
        replay(&mut c, &begin, 5).await?;
        ensure!(lab.service.metrics().cache_entries == cache);
        let strike = attack(&c)?;
        apply(&mut c, &mut d, &strike).await?;
        action(&mut c, &mut d, Intent::End).await?;
        action(&mut d, &mut c, Intent::End).await?;
        ensure!(c.view()?.round == Some(2) && c.view()?.revision == 8);
        sync(&mut b).await?;
        sync(&mut c).await?;
        sync(&mut d).await?;
        println!("a_result=room1=Aborted@6 room2=round2@8 cache_hit=StartBattle");
        b.disconnect();
        c.disconnect();
        d.disconnect();
        lab.finish(4, 2, 0).await
    })
    .await
}

#[tokio::test]
async fn s5_12_restart() -> Result<()> {
    // The second server itself verifies rebinding. Do not insert a probe listener here.
    let (port, old, id) = serve_once(RoomConfig::default(), None, 0, false, async |lab| {
        let (mut a, mut b) = lab.pair().await?;
        start(&mut a, &mut b).await?;
        let id = a.view()?.room_id;
        let old = a.context().server_instance_id;
        let peer = lab.peer(&a);
        a.disconnect();
        b.read("StateUpdate", None).await?;
        ensure!(b.view()?.phase == "Aborted");
        lab.closed(a.context()).await?;
        ensure!(matches!(peer.mark_joined(), Err(SendError::Closed)));
        ensure!(matches!(
            peer.send(None, super::pressure::snapshot(&a)?),
            Err(SendError::Closed)
        ));
        leave(&mut b).await?;
        lab.finish(2, 1, 0).await?;
        Ok((lab.port, old, id))
    })
    .await?;
    serve(RoomConfig::default(), None, port, async |lab| {
        let mut new = lab.clients.connect(port).await?;
        ensure!(new.context().server_instance_id != old);
        let rejected = join(&mut new, Some(id)).await?;
        ensure!(rejected["code"] == "ROOM_NOT_FOUND" && rejected["snapshot"].is_null());
        println!("a_result=FIN=1 lost_peer=Closed new_instance=true prior_room=ROOM_NOT_FOUND");
        new.disconnect();
        lab.finish(1, 0, 0).await
    })
    .await
}

#[tokio::test]
async fn s5_13_budget() -> Result<()> {
    let (mut config, id) = fixed("F-NORMAL.json")?;
    config.command_budget = 1;
    serve(config, id, 0, async |lab| {
        let (mut a, mut b) = lab.pair().await?;
        let p = play(&a, "spark_strike")?;
        apply(&mut a, &mut b, &p).await?;
        duplicate(&mut a, &p).await?;
        let extra = a.prepare(Uuid::new_v4(), Intent::End)?;
        unchanged(&mut a, &extra, "COMMAND_BUDGET_EXHAUSTED", Value::Null).await?;
        duplicate(&mut a, &p).await?;
        sync(&mut a).await?;
        sync(&mut b).await?;
        spark_once(&a)?;
        ensure!(lab.service.metrics().cache_entries == 1);
        leave(&mut a).await?;
        b.read("StateUpdate", None).await?;
        ensure!(b.view()?.phase == "Aborted");
        leave(&mut b).await?;
        println!("a_result=budget=1 restored=2 refused=1 FIN=2");
        lab.finish(2, 1, 0).await
    })
    .await
}

async fn terminal(win: bool) -> Result<()> {
    let (config, id) = fixed(if win { "F-WIN.json" } else { "F-LOSE.json" })?;
    serve(config, id, 0, async |lab| {
        let (mut a, mut b) = lab.pair().await?;
        let extra = attack(&a)?;
        let old = a.view()?.battle_id;
        if win {
            let p = play(&a, "spark_strike")?;
            apply(&mut a, &mut b, &p).await?;
        } else {
            action(&mut a, &mut b, Intent::End).await?;
            action(&mut b, &mut a, Intent::End).await?;
        }
        let s = a.view()?;
        let verdict = if win { "V-07" } else { "V-10" };
        let samples = fixture("verdicts.json")?;
        let exp = &samples["cases"]
            .as_array()
            .context("samples")?
            .iter()
            .find(|v| v["id"] == verdict)
            .context("verdict")?["expected"];
        ensure!(
            exp["phase"] == s.phase
                && exp["revision"] == s.revision
                && exp["round"] == json!(s.round)
                && exp["enemy_hp"] == s.enemy.as_ref().context("enemy")?.hp
        );
        for (i, p) in s.players.iter().enumerate() {
            ensure!(
                exp["hp"][i] == p.hp
                    && exp["energy"][i] == p.energy
                    && exp["hand_counts"][i] == p.hand_count,
                "terminal values"
            );
        }
        unchanged(&mut a, &extra, "INVALID_PHASE", Value::Null).await?;
        sync(&mut b).await?;
        restart(&mut a, &mut b).await?;
        start(&mut a, &mut b).await?;
        ensure!(a.view()?.battle_id != old);
        sync(&mut a).await?;
        sync(&mut b).await?;
        println!("a_result={verdict} restarted=1 generation=2");
        a.disconnect();
        b.disconnect();
        lab.finish(2, 1, 0).await
    })
    .await
}
#[tokio::test]
async fn s5_15_win() -> Result<()> {
    terminal(true).await
}
#[tokio::test]
async fn s5_15_loss() -> Result<()> {
    terminal(false).await
}

// Additional limit check from the domain design. Change only this run's in-memory fixture.
#[tokio::test]
async fn s5_09_generation_limit() -> Result<()> {
    let (mut config, id) = fixed("F-WIN.json")?;
    config
        .fixture
        .as_mut()
        .context("fixed state")?
        .lobby_generation = u32::MAX;
    serve(config, id, 0, async |lab| {
        let (mut a, mut b) = lab.pair().await?;
        let p = play(&a, "spark_strike")?;
        apply(&mut a, &mut b, &p).await?;
        ensure!(a.view()?.phase == "Victory" && a.view()?.lobby_generation == u32::MAX);
        let p = a.prepare(Uuid::new_v4(), Intent::Restart)?;
        let receipt = rpc(&mut a, &p, "CommandResult").await?;
        let closed = timeout(Duration::from_secs(1), async {
            while lab.service.metrics().rooms != 0 {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .is_ok();
        if closed {
            for c in [&mut a, &mut b] {
                c.read("RoomClosed", None).await?;
                ensure!(c.view()?.phase == "Closed" && c.view()?.lobby_generation == u32::MAX);
                c.expect_fin().await?;
            }
        } else {
            sync(&mut b).await?;
        }
        println!(
            "a_result=limit={} code={} closed={closed} peer={} rooms={} bindings={}",
            b.view()?.lobby_generation,
            receipt["code"],
            b.view()?.phase,
            lab.service.metrics().rooms,
            lab.service.metrics().bindings
        );
        a.disconnect();
        b.disconnect();
        lab.finish(2, 1, 0).await?;
        ensure!(closed, "room still usable at the lobby generation limit");
        Ok(())
    })
    .await
}
