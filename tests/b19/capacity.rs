//! Generation two has just one record direction. Match receipts by sequence
//! only after checking that both the generation and direction are correct.
use super::*;
use std::collections::BTreeSet;
use tokio::time::Instant;

const CAP: usize = 16;

#[derive(Default, Debug, PartialEq)]
struct Receipts {
    queued: BTreeSet<u64>,
    written: BTreeSet<u64>,
    pending: BTreeSet<u64>,
    peak: usize,
}

fn terminal(frame: &Value) -> bool {
    frame["kind"] == "close" && frame["generation"] == 2 && frame["reason"] == "LIMIT"
}

// Replaying at most a few dozen frames also catches a late duplicate after
// the first close. Neither side is allowed to send a second terminal frame.
fn receipts(frames: &[Value], closed: bool) -> Result<Receipts> {
    let mut r = Receipts::default();
    let mut ended = false;
    for f in frames {
        ensure!(
            !ended && f["generation"] == 2,
            "late frame or wrong generation"
        );
        match f["kind"].as_str() {
            Some("bound" | "handshake") if r.queued.is_empty() => continue,
            Some("close") if terminal(f) => {
                ended = true;
                continue;
            }
            Some("relay") if f["direction"] == "i2r" => {}
            _ => anyhow::bail!("unexpected sender frame"),
        }
        let seq = f["seq"].as_u64().context("relay sequence")?;
        match f["status"].as_str() {
            Some("queued") => {
                ensure!(
                    seq == r.queued.len() as u64 + 1 && r.queued.insert(seq),
                    "duplicate or missing queued"
                );
                r.pending.insert(seq);
                r.peak = r.peak.max(r.pending.len());
                ensure!(r.peak <= CAP, "too many outstanding");
            }
            Some("written") => {
                ensure!(
                    r.pending.remove(&seq) && r.written.insert(seq),
                    "written without pending"
                );
                ensure!(seq == r.written.len() as u64, "out-of-order completion");
            }
            _ => anyhow::bail!("unknown relay status"),
        }
    }
    ensure!(ended == closed, "missing or early sender close");
    Ok(r)
}

fn deliveries(frames: &[Value], accepted: u64, closed: bool) -> Result<()> {
    let mut count = 0;
    let mut ended = false;
    for f in frames {
        ensure!(
            !ended && f["generation"] == 2,
            "late delivery or wrong generation"
        );
        match f["kind"].as_str() {
            Some("bound" | "handshake") if count == 0 => {}
            Some("record") if f["direction"] == "i2r" => {
                count += 1;
                ensure!(f["seq"] == count, "delivery gap or duplicate");
            }
            Some("close") if terminal(f) => ended = true,
            _ => anyhow::bail!("unexpected receiver frame"),
        }
    }
    ensure!(
        ended == closed && count == accepted,
        "unexpected receiver close or delivery count"
    );
    Ok(())
}

pub(super) async fn sync(game: &mut Game, revision: u64) -> Result<()> {
    let reply = game.call("SyncState", json!({})).await?;
    ensure!(
        reply["reason"] == "sync"
            && game.view["phase"] == "PlayerPhase"
            && game.revision() == revision,
        "game sync or revision mismatch"
    );
    Ok(())
}

pub(super) async fn run_limit(
    init: &mut Game,
    resp: &mut Game,
    service: &RoomService,
    prior_frames: u64,
    revision: u64,
    pause_after: u64,
) -> Result<((), Vec<String>)> {
    let interval = std::env::var("B19_INTERVAL_MS")
        .unwrap_or_else(|_| "205".into())
        .parse::<u64>()?;
    ensure!(matches!(interval, 205 | 260));
    let before = service.metrics();
    ensure!(before.chat_active == 1 && before.chat_frames == prior_frames + 1);
    if pause_after == 1 {
        timeout(WAIT, &mut resp.chat_mut().paused)
            .await
            .context("reader pause timeout")??;
    }
    sync(init, revision).await?;
    sync(resp, revision).await?;
    // Exceed the game write deadline with no polling or capacity traffic.
    sleep(Duration::from_millis(5600)).await;
    sync(init, revision).await?;
    sync(resp, revision).await?;
    ensure!(service.metrics().decided == before.decided);

    let mut sent = Vec::new();
    let mut played = false;
    let mut seq = 2u32;
    // A receipt is awaited on every accepted write. Stop as soon as the
    // *outstanding set* reaches 16, regardless of the absolute sequence.
    let frozen = loop {
        ensure!(seq <= 40, "receiver window never filled");
        let value = record_large(2, "i2r", seq);
        let started = Instant::now();
        sent.push(started);
        init.chat_mut().write(&value).await?;
        until("queued", init.chat(), 1, |f| {
            f["kind"] == "relay" && f["seq"] == seq && f["status"] == "queued"
        })
        .await?;
        if pause_after == 2 && seq == 2 {
            timeout(WAIT, &mut resp.chat_mut().paused)
                .await
                .context("reader pause timeout")??;
        }
        if u64::from(seq) <= pause_after + 1 {
            until("prime", init.chat(), 1, |f| {
                f["kind"] == "relay" && f["seq"] == seq && f["status"] == "written"
            })
            .await?;
        }
        let now = receipts(&init.chat().frames(), false)?;
        ensure!(now.queued.len() == seq as usize);
        if !played && now.pending.len() >= CAP / 2 {
            ensure!(service.metrics().decided == before.decided);
            let payload = play(init)?;
            let reply = init.call("PlayCard", payload).await?;
            assert_applied(&reply, revision + 1)?;
            sync(resp, revision + 1).await?;
            ensure!(init.revision() == resp.revision());
            ensure!(
                service.metrics().decided == before.decided + 1
                    && service.metrics().chat_active == 1
            );
            let after = receipts(&init.chat().frames(), false)?;
            ensure!(
                now.pending.intersection(&after.pending).next().is_some(),
                "no write stalled during play"
            );
            played = true;
        }
        // Include receipt latency and the game command in the pacing period.
        // A delayed iteration must never cause the next two sends to bunch up.
        tokio::time::sleep_until(started + Duration::from_millis(interval)).await;
        let stable = receipts(&init.chat().frames(), false)?;
        if stable.pending.len() == CAP {
            break stable;
        }
        seq += 1;
    };
    ensure!(played && frozen.peak == CAP);
    deliveries(&resp.chat().frames(), pause_after, false)?;
    let accepted = seq as u64;
    ensure!(
        service.metrics().chat_frames == prior_frames + accepted,
        "room forwarded count"
    );
    let first = *frozen.pending.first().context("no stall")?;
    let start = sent[first as usize - 2];
    sent.push(Instant::now());
    let min_gap = sent
        .windows(2)
        .map(|w| w[1] - w[0])
        .min()
        .context("no gap")?;
    ensure!(min_gap >= Duration::from_millis(interval));
    ensure!(
        sent.windows(6)
            .all(|w| w[5] - w[0] >= Duration::from_secs(1)),
        "rate overlap"
    );

    init.chat_mut()
        .write(&record_large(2, "i2r", seq + 1))
        .await?;
    until("sender LIMIT", init.chat(), 1, terminal).await?;
    ensure!(
        receipts(&init.chat().frames(), true)? == frozen,
        "overflow generated a receipt"
    );
    let pending_ms = start.elapsed().as_millis();
    resp.chat_mut()
        .resume
        .take()
        .context("missing resume")?
        .send(())
        .map_err(|_| anyhow::anyhow!("paused reader exited"))?;

    // Wait for both FINs, then verify all observations, including anything
    // buffered after close. Never manufacture written for abandoned receipts.
    for game in [&mut *init, &mut *resp] {
        timeout(WAIT, &mut game.chat_mut().reader)
            .await
            .context("reader FIN timeout")???;
    }
    ensure!(
        receipts(&init.chat().frames(), true)? == frozen,
        "late relay"
    );
    deliveries(&resp.chat().frames(), accepted, true)?;
    sync(init, revision + 1).await?;
    sync(resp, revision + 1).await?;
    let after = service.metrics();
    ensure!(after.chat_active == 0 && after.chat_closed == before.chat_closed + 1);
    ensure!(after.chat_frames == prior_frames + accepted && after.decided == before.decided + 1);

    let summary = json!({
        "intervalMs":interval, "minGapMs":min_gap.as_millis(), "oldestPendingMs":pending_ms,
        "pauseAfter":pause_after, "firstPending":first, "peak":frozen.peak, "queued":frozen.queued.len(),
        "written":frozen.written.len(), "overflowSeq":seq+1, "delivered":accepted,
        "decidedDelta":after.decided - before.decided, "revisionDelta":resp.revision() - revision,
        "active":after.chat_active, "closedDelta":after.chat_closed - before.chat_closed
    });
    println!("capacity={summary}");
    Ok(((), vec![summary.to_string()]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn relay(seq: u64, status: &str) -> Value {
        json!({"kind":"relay", "generation":2, "direction":"i2r", "seq":seq, "status":status})
    }

    fn close() -> Value {
        json!({"kind":"close", "generation":2, "reason":"LIMIT"})
    }

    #[test]
    fn high_sequence_does_not_imply_capacity() {
        let mut frames = Vec::new();
        for seq in 1..=20 {
            frames.extend([relay(seq, "queued"), relay(seq, "written")]);
        }
        let drained = receipts(&frames, false).unwrap();
        assert_eq!(drained.peak, 1);
        assert!(drained.pending.is_empty());
        frames.extend((21..=36).map(|seq| relay(seq, "queued")));
        assert_eq!(receipts(&frames, false).unwrap().pending.len(), CAP);
        frames.push(relay(37, "queued"));
        assert!(receipts(&frames, false).is_err());
    }

    #[test]
    fn malformed_receipts_and_late_frames_fail() {
        let q = relay(1, "queued");
        let w = relay(1, "written");
        let mut stale = q.clone();
        stale["generation"] = json!(1);
        let mut reverse = q.clone();
        reverse["direction"] = json!("r2i");
        for frames in [
            vec![q.clone(), q.clone(), close()],
            vec![w.clone(), q.clone(), close()],
            vec![q.clone(), w.clone(), w.clone(), close()],
            vec![q.clone(), relay(2, "queued"), relay(2, "written"), close()],
            vec![q.clone(), close(), w],
            vec![q.clone(), close(), close()],
            vec![stale, close()],
            vec![reverse, close()],
            vec![q, json!({"kind":"reject","reason":"LIMIT"})],
        ] {
            assert!(receipts(&frames, true).is_err());
        }
    }

    #[test]
    fn receiver_requires_exact_prefix_then_one_current_close() {
        let one = record(2, "i2r", 1);
        let two = record(2, "i2r", 2);
        assert!(deliveries(&[one.clone(), close()], 1, true).is_ok());
        for frames in [
            vec![one.clone()],
            vec![one.clone(), one.clone(), close()],
            vec![one.clone(), two.clone(), close()],
            vec![one.clone(), close(), two],
            vec![one.clone(), close(), close()],
            vec![
                one.clone(),
                json!({"kind":"close","generation":1,"reason":"LIMIT"}),
            ],
            vec![one, json!({"kind":"close","generation":2,"reason":"ENDED"})],
        ] {
            assert!(deliveries(&frames, 1, true).is_err());
        }
    }
}
