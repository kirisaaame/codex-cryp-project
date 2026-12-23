mod observation;
mod session;

use anyhow::{Context, Result, bail, ensure};
use sgl_transport::{Server, frame::LIMIT};
use std::{path::Path, time::Duration};
use wtransport::Connection;

async fn echo(connection: Connection, session: u64) -> Result<()> {
    let (mut tx, mut rx) = connection.accept_bi().await?;
    let early = rx.quic_stream().is_0rtt();
    println!("session={session} event=stream early={early}");
    ensure!(!early, "early stream");
    let one = async {
        let mut bytes = [0; 4];
        rx.read_exact(&mut bytes).await?;
        ensure!(rx.read(&mut [0]).await?.is_none(), "oversized probe");
        let id = u32::from_be_bytes(bytes);
        println!("session={session} event=received id={id}");
        tx.write_all(&bytes).await?;
        println!("session={session} event=sent id={id}");
        // The echo client validates the ID and FIN, then closes the session.
        // Queue FIN without racing a separate peer acknowledgement against
        // that close. S3 drains its persistent stream in session::write_loop.
        tx.quic_stream_mut().finish()?;
        connection.closed().await;
        Ok::<(), anyhow::Error>(())
    };
    tokio::select! {
        biased;
        Ok(_) = connection.accept_bi() => {
            println!("session={session} event=rejected field=second_bi");
            bail!("second stream")
        },
        result = one => result,
    }
}

async fn shutdown() -> Result<()> {
    // The verification harness owns a pipe to this process only.
    if std::env::args().nth(1).as_deref() == Some("--stop-on-stdin") {
        let (send, recv) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let _ = send.send(std::io::stdin().read_line(&mut String::new()));
        });
        recv.await??;
    } else {
        tokio::signal::ctrl_c().await?;
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let frames = std::env::args().any(|arg| arg == "--frames");
    let lab = std::env::args().find_map(|arg| arg.strip_prefix("--lab=").map(str::to_owned));
    let (port, dir) = match lab.as_deref() {
        None => (4433, "local-data/certs/quic"),
        Some("trusted") => (4433, "local-data/certs/quic-s2/trusted"),
        Some("untrusted") => (4434, "local-data/certs/quic-s2/untrusted"),
        Some("hostname") => (4435, "local-data/certs/quic-s2/hostname"),
        _ => bail!("unknown certificate fixture"),
    };
    if lab.is_some() {
        observation::install();
    }

    let limit = if frames {
        Duration::from_secs(30)
    } else {
        LIMIT
    };
    let server = Server::bind(port, Path::new(dir), limit)
        .context("check local certificate fixtures and loopback ports")?
        .with_probe_limits(limit, frames.then_some(Duration::from_secs(10)));
    if frames {
        server.serve(session::NoRooms, shutdown()).await
    } else {
        server.serve_connections(echo, shutdown()).await
    }
}
