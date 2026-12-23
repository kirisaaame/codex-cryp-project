mod observation;
mod session;

use anyhow::{Context, Result, bail, ensure};
use sgl_transport::{allowed, server_config};
use std::{path::Path, time::Duration};
use tokio::{task::JoinSet, time::timeout};
use wtransport::{Endpoint, endpoint::IncomingSession};

const LIMIT: Duration = Duration::from_secs(5);
const MAX_SESSIONS: usize = 16;

async fn serve(
    incoming: IncomingSession,
    session: u64,
    port: u16,
    instance: Option<sgl_protocol::Uuid>,
) -> Result<()> {
    println!(
        "session={session} event=incoming port={port} peer={}",
        incoming.remote_address()
    );
    // IncomingSession awaits Quinn's completed handshake; never enter 0-RTT.
    let request = timeout(LIMIT, incoming).await??;
    if !allowed(port, request.authority(), request.path(), request.origin()) {
        let field = if request.origin() != Some(sgl_transport::ORIGIN) {
            "origin"
        } else if request.path() != sgl_transport::PATH {
            "path"
        } else {
            "authority"
        };
        println!("session={session} event=rejected field={field}");
        request.forbidden().await;
        return Ok(());
    }
    let connection = timeout(LIMIT, request.accept()).await??;
    ensure!(
        connection.handshake_data().alpn() == Some(b"h3"),
        "unexpected ALPN"
    );
    println!(
        "session={session} event=accepted alpn=h3 peer={}",
        connection.remote_address()
    );

    // Only police WebTransport application traffic. HTTP/3 has its own streams.
    let exchange = async {
        if let Some(id) = instance {
            session::run(&connection, id, session).await?;
            return Ok(None);
        }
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
            Ok(_) = connection.accept_bi() => Ok(Some("second_bi")),
            result = one => result.map(|_| None),
        }
    };
    let violation = tokio::select! {
        biased;
        Ok(_) = connection.accept_uni() => Some("uni"),
        Ok(_) = connection.receive_datagram() => Some("datagram"),
        result = exchange => match result {
            Ok(value) => value,
            Err(err) => {
                connection.close(1u32.into(), b"stream ended");
                return Err(err);
            }
        },
    };
    if let Some(kind) = violation {
        println!("session={session} event=rejected field={kind}");
        connection.close(1u32.into(), b"unexpected application traffic");
    } else if instance.is_some() {
        connection.close(0u32.into(), b"session complete");
    }
    let stats = connection.quic_connection().stats();
    println!(
        "session={session} event=udp port={port} peer={} rx={} tx={} rx_bytes={} tx_bytes={}",
        connection.remote_address(),
        stats.udp_rx.datagrams,
        stats.udp_tx.datagrams,
        stats.udp_rx.bytes,
        stats.udp_tx.bytes
    );
    Ok(())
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
    let instance = std::env::args().any(|arg| arg == "--frames").then(|| {
        sgl_protocol::prepare();
        sgl_protocol::Uuid::new_v4()
    });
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
    let bind = |ip: std::net::IpAddr| -> Result<_> {
        let addr = (ip, port).into();
        let idle = if instance.is_some() {
            Duration::from_secs(30)
        } else {
            LIMIT
        };
        let config = server_config(addr, Path::new(dir), idle)
            .context("check local certificate fixtures")?;
        Endpoint::server(config).with_context(|| format!("bind {addr}"))
    };
    let v4 = bind(std::net::Ipv4Addr::LOCALHOST.into())?;
    let v6 = bind(std::net::Ipv6Addr::LOCALHOST.into())?;
    println!("event=policy tls=1.3 suite=TLS_AES_256_GCM_SHA384 group=X25519 early_data=0");
    println!("event=ready url=https://localhost:{port}/game");
    let mut tasks = JoinSet::new();
    let mut next = 0_u64;
    let stop = shutdown();
    tokio::pin!(stop);
    loop {
        let incoming = tokio::select! {
            result = &mut stop => { result?; break; }
            Some(result) = tasks.join_next() => { result?; continue; }
            incoming = v4.accept() => incoming,
            incoming = v6.accept() => incoming,
        };
        if tasks.len() >= MAX_SESSIONS {
            incoming.refuse();
            continue;
        }
        next += 1;
        let session = next;
        tasks.spawn(async move {
            let total = if instance.is_some() {
                Duration::from_secs(30)
            } else {
                LIMIT
            };
            match timeout(total, serve(incoming, session, port, instance)).await {
                Ok(Ok(())) => (),
                Ok(Err(_)) => println!("session={session} event=error"),
                Err(_) => println!("session={session} event=timeout"),
            }
            println!("session={session} event=closed");
        });
    }
    v4.close(0u32.into(), b"shutdown");
    v6.close(0u32.into(), b"shutdown");
    tasks.shutdown().await;
    timeout(Duration::from_secs(2), async {
        tokio::join!(v4.wait_idle(), v6.wait_idle());
    })
    .await?;
    println!("event=stopped");
    Ok(())
}
