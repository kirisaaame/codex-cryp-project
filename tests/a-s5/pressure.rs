//! Deterministic capacity checks on a single-threaded runtime.
use super::*;
use sgl_protocol::{Body, StateUpdate};
use sgl_transport::{SendError, frame};

pub(super) fn snapshot(c: &Client) -> Result<Body> {
    Ok(Body::StateUpdate(StateUpdate {
        snapshot: Box::new(serde_json::from_value(same(c)?)?),
        reason: "card_played".into(),
    }))
}

#[tokio::test]
async fn s5_14_room_queue() -> Result<()> {
    let (mut config, id) = fixed("F-NORMAL.json")?;
    config.queue = 1;
    serve(config, id, 0, async |lab| {
        let (mut a, mut b) = lab.pair().await?;
        let sync_req = a.prepare(Uuid::new_v4(), Intent::Sync)?;
        let play = play(&a, "spark_strike")?;
        lab.log.lock().unwrap().hold = vec![sync_req.id(), play.id()];
        a.write_pair(&sync_req, &play).await?;
        let batch = lab.held(2).await?;
        let before = lab.service.metrics();
        // No await between these calls: the consumer cannot run during this burst.
        for (peer, req) in batch {
            lab.service.handle(&peer, req);
        }
        let at_limit = lab.service.metrics();
        ensure!(at_limit.enqueued == before.enqueued + 1 && at_limit.dequeued == before.dequeued);
        let err = a.read("ProtocolError", Some(play.id())).await?;
        ensure!(err["code"] == "SERVER_BUSY" && err["fatal"] == false);
        a.read("StateUpdate", Some(sync_req.id())).await?;
        ensure!(a.view()?.revision == 5 && lab.service.metrics().cache_entries == 0);
        apply(&mut a, &mut b, &play).await?;
        duplicate(&mut a, &play).await?;
        spark_once(&a)?;
        sync(&mut b).await?;
        ensure!(
            lab.service.metrics().cache_entries == 1
                && lab.service.metrics().decided == before.decided + 2
        );
        println!("a_result=capacity=1 peak=1 busy=1 committed=1 duplicate=1");
        a.disconnect();
        b.disconnect();
        lab.finish(2, 1, 1).await
    })
    .await
}

#[tokio::test]
async fn s5_14_output() -> Result<()> {
    let (config, id) = fixed("F-NORMAL.json")?;
    serve(config, id, 0, async |lab| {
        let (mut a, mut b) = lab.pair().await?;
        sync(&mut a).await?;
        let sender = lab.peer(&a);
        let capacity = frame::OUTPUT;
        // The player stops polling. The scheduler also holds the writer for one burst.
        // This isolates the bounded peer FIFO from OS and QUIC buffering.
        for _ in 0..capacity {
            sender.send(None, snapshot(&a)?)?;
        }
        ensure!(matches!(
            sender.send(None, snapshot(&a)?),
            Err(SendError::Full)
        ));
        ensure!(matches!(
            sender.send(None, snapshot(&a)?),
            Err(SendError::Closed)
        ));
        a.pause_reads(Duration::from_millis(50)).await;
        lab.closed(a.context()).await?;
        let push = b.read("StateUpdate", None).await?;
        ensure!(
            push["reason"] == "aborted" && b.view()?.phase == "Aborted" && b.view()?.revision == 6
        );
        sync(&mut b).await?;
        println!("a_result=output_limit={capacity} peak={capacity} Full=1 Closed=1 peer=Aborted");
        b.disconnect();
        lab.finish(2, 1, 0).await
    })
    .await
}
