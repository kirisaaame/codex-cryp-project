use std::{net::SocketAddr, path::Path, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use tokio::{task::JoinSet, time::timeout};
use wtransport::{Endpoint, Identity, ServerConfig, endpoint::IncomingSession};

const LIMIT: Duration = Duration::from_secs(5);
const MAX_SESSIONS: usize = 16;

fn allowed(authority: &str, path: &str, origin: Option<&str>) -> bool {
    authority == "localhost:4433" && path == "/game" && origin == Some("https://localhost:3000")
}

async fn echo(incoming: IncomingSession, session: u64) -> Result<()> {
    let request = incoming.await?;
    if !allowed(request.authority(), request.path(), request.origin()) {
        request.forbidden().await;
        bail!("request rejected");
    }
    let connection = request.accept().await?;
    ensure!(
        connection.handshake_data().alpn() == Some(b"h3"),
        "unexpected ALPN"
    );
    println!(
        "session={session} event=accepted alpn=h3 peer={}",
        connection.remote_address()
    );

    // A probe is exactly one u32 followed by FIN, regardless of read boundaries.
    let (mut tx, mut rx) = connection.accept_bi().await?;
    let mut bytes = [0; 4];
    rx.read_exact(&mut bytes).await?;
    ensure!(rx.read(&mut [0]).await?.is_none(), "oversized probe");
    let id = u32::from_be_bytes(bytes);
    println!("session={session} event=received id={id}");
    tx.write_all(&bytes).await?;
    println!("session={session} event=sent id={id}");
    tx.finish().await?;
    // Let the browser consume the response before dropping the connection.
    connection.closed().await;
    Ok(())
}

async fn config(addr: SocketAddr) -> Result<ServerConfig> {
    let dir = Path::new("local-data/certs/quic");
    let identity = Identity::load_pemfiles(dir.join("server.pem"), dir.join("server-key.pem"))
        .await
        .context("run npm run quic:certs from the repository root")?;
    let mut tls = wtransport::tls::server::build_default_tls_config(identity);
    tls.max_early_data_size = 0;
    Ok(ServerConfig::builder()
        .with_bind_address(addr)
        .with_custom_tls(tls)
        .max_idle_timeout(Some(LIMIT))?
        .build())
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
    let v4 = Endpoint::server(config("127.0.0.1:4433".parse()?).await?)
        .context("bind 127.0.0.1:4433")?;
    let v6 = Endpoint::server(config("[::1]:4433".parse()?).await?).context("bind [::1]:4433")?;
    println!("event=ready url=https://localhost:4433/game");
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
            match timeout(LIMIT, echo(incoming, session)).await {
                Ok(Ok(())) => (),
                Ok(Err(error)) => eprintln!("session={session} event=error reason={error}"),
                Err(_) => eprintln!("session={session} event=timeout"),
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

#[cfg(test)]
mod tests {
    use super::allowed;

    #[test]
    fn only_expected_browser_request_is_accepted() {
        let valid = Some("https://localhost:3000");
        assert!(allowed("localhost:4433", "/game", valid));
        assert!(!allowed("localhost:4433", "/game", None));
        assert!(!allowed(
            "localhost:4433",
            "/game",
            Some("http://localhost:3000")
        ));
        assert!(!allowed("localhost:4433", "/game?x=1", valid));
        assert!(!allowed("other:4433", "/game", valid));
    }
}
