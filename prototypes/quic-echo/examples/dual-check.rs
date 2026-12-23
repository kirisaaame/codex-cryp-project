//! Two pairs against the S3 NoRooms handler. Never use as a room verdict test.
mod common;
#[path = "common/framed.rs"]
mod framed;

use anyhow::{Context, Result, ensure};
use framed::Client;
use serde_json::{Value, json};
use sgl_protocol::Uuid;
use sgl_transport::frame;
use std::{sync::LazyLock, time::Duration};
use tokio::time::{Instant, sleep, timeout};

fn command(name: &str, instance: Uuid, id: Uuid) -> Result<String> {
    static FIXTURES: LazyLock<Value> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../../protocol/examples.json"))
            .expect("bundled examples")
    });
    let mut message = FIXTURES["examples"]
        .as_array()
        .context("examples")?
        .iter()
        .find(|e| e["name"] == name)
        .context("unknown example")?["message"]
        .clone();
    message["command_id"] = json!(id);
    message["server_instance_id"] = json!(instance);
    Ok(message.to_string())
}

async fn expect(client: &mut Client, attempt: framed::Attempt, expected: &str) -> Result<()> {
    let reply = client.receipt(attempt).await?;
    ensure!(
        reply["type"] == "ProtocolError"
            && reply["payload"]["code"] == expected
            && reply["payload"]["fatal"] == false,
        "unexpected mock reply on {}",
        client.name
    );
    Ok(())
}

async fn exchange(client: &mut Client, phase: &str, wire: &str, expected: &str) -> Result<()> {
    let attempt = client.send(phase, wire).await?;
    expect(client, attempt, expected).await
}

async fn ordering() -> Result<()> {
    let (mut a, mut b) = tokio::try_join!(Client::connect("A", None), Client::connect("B", None))?;
    let instance = a.ctx.server_instance_id;
    ensure!(
        instance == b.ctx.server_instance_id && a.ctx != b.ctx,
        "not two independent sessions"
    );
    // Different responses for the very same ID expose cross-connection routing errors.
    let shared = Uuid::new_v4();
    let create = command("create_room", instance, shared)?;
    let ready = command("ready", instance, shared)?;
    let (first, other) =
        tokio::try_join!(a.send("concurrent", &create), b.send("concurrent", &ready))?;
    // Keep two requests outstanding on A before polling either reader.
    let next = command("sync", instance, Uuid::new_v4())?;
    let second = a.send("pipeline", &next).await?;
    tokio::try_join!(
        expect(&mut a, first, "SERVER_BUSY"),
        expect(&mut b, other, "NOT_JOINED")
    )?;
    expect(&mut a, second, "NOT_JOINED").await?;
    // Wait at each receipt to impose a reproducible order across connections.
    let script = [
        (
            "A",
            command("create_room", instance, Uuid::new_v4())?,
            "SERVER_BUSY",
        ),
        (
            "B",
            command("ready", instance, Uuid::new_v4())?,
            "NOT_JOINED",
        ),
        (
            "A",
            command("sync", instance, Uuid::new_v4())?,
            "NOT_JOINED",
        ),
        (
            "B",
            command("join_room", instance, Uuid::new_v4())?,
            "SERVER_BUSY",
        ),
    ];
    for _ in 0..2 {
        for (side, wire, code) in &script {
            let client = if *side == "A" { &mut a } else { &mut b };
            exchange(client, "replay", wire, code).await?;
        }
    }
    a.finish().await?;
    exchange(&mut b, "after_fin", &ready, "NOT_JOINED").await?;
    b.finish().await
}

async fn pressure() -> Result<()> {
    let (mut slow, mut fast) = tokio::try_join!(
        Client::connect("slow", Some(4096)),
        Client::connect("fast", None)
    )?;
    let instance = fast.ctx.server_instance_id;
    let start = Instant::now();
    // Stay below the 40-frame burst. Only the slow client's reader stops polling.
    for _ in 0..24 {
        let wire = command("create_room", instance, Uuid::new_v4())?;
        slow.send("no_read", &wire).await?;
    }
    sleep(Duration::from_millis(250)).await;
    let wire = command("join_room", instance, Uuid::new_v4())?;
    exchange(&mut fast, "during_block", &wire, "SERVER_BUSY").await?;
    ensure!(start.elapsed() < frame::LIMIT, "other session stalled");
    timeout(Duration::from_secs(8), slow.connection.closed()).await?;
    let elapsed = start.elapsed();
    ensure!(elapsed >= frame::LIMIT, "premature disconnect");
    println!(
        "{}",
        json!({"event":"blocked","client":slow.name,"connection_id":slow.ctx.connection_id,
        "elapsed_ms":elapsed.as_millis()})
    );
    exchange(&mut fast, "after_block", &wire, "SERVER_BUSY").await?;
    fast.finish().await
}

#[tokio::main]
async fn main() -> Result<()> {
    timeout(Duration::from_secs(16), async {
        ordering().await?;
        pressure().await
    })
    .await?
}
