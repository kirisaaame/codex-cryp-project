//! A-only browser acceptance process. Use the candidate's actual room and transport.
use anyhow::Result;
use sgl_room::{RoomConfig, RoomService};
use sgl_transport::Server;
use std::{io, path::Path, time::Duration};
use tokio::sync::oneshot;

#[tokio::main]
async fn main() -> Result<()> {
    let mut config = RoomConfig::default();
    if std::env::args().nth(1).as_deref() == Some("04") {
        let fixture: serde_json::Value =
            serde_json::from_slice(&std::fs::read("tests/fixtures/F-NORMAL.json")?)?;
        config = config.fixed(serde_json::from_value(fixture["state"].clone())?);
    }
    let service = RoomService::spawn(config);
    let server = Server::bind(
        4433,
        Path::new("local-data/certs/quic"),
        Duration::from_secs(30),
    )?;
    let watcher = service.clone();
    let sample = tokio::spawn(async move {
        let mut last = None;
        loop {
            let m = watcher.metrics();
            if last != Some(m) {
                println!(
                    "event=sample rooms={} bindings={} tasks={} cache={} cleaned={} decided={}",
                    m.rooms, m.bindings, m.ai_tasks, m.cache_entries, m.cleaned, m.decided
                );
                last = Some(m);
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    });
    let (tx, rx) = oneshot::channel();
    std::thread::spawn(move || {
        let _ = io::stdin().read_line(&mut String::new());
        let _ = tx.send(());
    });
    let stop = async {
        let _ = rx.await;
        service.shutdown().await;
        Ok(())
    };
    let result = server.serve(service.clone(), stop).await;
    sample.abort();
    service.shutdown().await;
    result
}
