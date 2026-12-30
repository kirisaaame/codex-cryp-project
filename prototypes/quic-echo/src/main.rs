mod observation;
mod session;

use anyhow::{Context, Result, bail, ensure};
use sgl_protocol::Uuid;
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

struct Isolation {
    page: u16,
    udp: u16,
    scenario: &'static str,
    fixture: &'static str,
    run: Uuid,
}

impl Isolation {
    fn parse(args: &[String]) -> Result<Self> {
        let [stop, mode, page, udp, scenario, run] = args else {
            bail!("invalid isolation arguments");
        };
        ensure!(stop == "--stop-on-stdin" && mode == "--isolate");
        let (scenario, fixture) = match scenario.as_str() {
            "normal" => ("normal", "trusted"),
            "cert_untrusted" => ("cert_untrusted", "untrusted"),
            "cert_hostname" => ("cert_hostname", "hostname"),
            "duplicate_request" => ("duplicate_request", "trusted"),
            "forged_value" => ("forged_value", "trusted"),
            _ => bail!("unknown scenario"),
        };
        let id = Uuid::parse_str(run)?;
        ensure!(id.get_version_num() == 4 && id.to_string() == *run);
        let page = page.parse()?;
        let udp = udp.parse()?;
        ensure!(page > 0 && page != 443 && udp != 443);
        Ok(Self {
            page,
            udp,
            scenario,
            fixture,
            run: id,
        })
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let isolated = args
        .iter()
        .any(|a| a == "--isolate")
        .then(|| Isolation::parse(&args))
        .transpose()?;
    let frames = isolated.is_some() || args.iter().any(|arg| arg == "--frames");
    let lab = isolated
        .as_ref()
        .map(|i| i.fixture)
        .or_else(|| args.iter().find_map(|arg| arg.strip_prefix("--lab=")));
    let default_port = match lab {
        None | Some("trusted") => 4433,
        Some("untrusted") => 4434,
        Some("hostname") => 4435,
        Some("expired") => 4436,
        Some("future") => 4437,
        // These must fail before binding. Never reserve a browser port for them.
        Some("corrupt" | "mismatch") => 0,
        _ => bail!("unknown certificate fixture"),
    };
    let port = isolated.as_ref().map_or(default_port, |i| i.udp);
    let dir = if let Some(kind) = lab {
        observation::install();
        Path::new("local-data/certs/quic-s2-v2").join(kind)
    } else {
        Path::new("local-data/certs/quic").to_owned()
    };

    let limit = if frames {
        Duration::from_secs(30)
    } else {
        LIMIT
    };
    let mut server = Server::bind(port, &dir, limit)
        .inspect_err(|error| {
            if lab.is_some() {
                let reason = if let Some(io) = error.downcast_ref::<std::io::Error>() {
                    match io.kind() {
                        std::io::ErrorKind::AddrInUse => "port_in_use",
                        _ => "io_error",
                    }
                } else if matches!(
                    error.downcast_ref::<rustls::pki_types::pem::Error>(),
                    Some(rustls::pki_types::pem::Error::Io(_))
                ) {
                    "certificate_io"
                } else if matches!(
                    error.downcast_ref::<rustls::Error>(),
                    Some(rustls::Error::InconsistentKeys(
                        rustls::InconsistentKeys::KeyMismatch
                    ))
                ) {
                    "key_mismatch"
                } else if matches!(
                    error.downcast_ref::<rustls::pki_types::pem::Error>(),
                    Some(rustls::pki_types::pem::Error::Base64Decode(_))
                ) {
                    "invalid_pem"
                } else {
                    "undetermined"
                };
                println!("event=startup_error reason={reason}");
            }
        })
        .context("check local certificate fixtures and loopback ports")?
        .with_probe_limits(limit, frames.then_some(Duration::from_secs(10)));
    let mut experiment = None;
    if let Some(i) = isolated {
        server = server.with_page_port(i.page)?;
        if i.scenario != "normal" {
            experiment = Some((i.scenario, i.run));
        }
        println!(
            "event=isolation run_id={} scenario={} fixture={} page_port={} udp_port={}",
            i.run,
            i.scenario,
            i.fixture,
            i.page,
            server.port()
        );
    }
    if frames {
        server.serve(session::NoRooms(experiment), shutdown()).await
    } else {
        server.serve_connections(echo, shutdown()).await
    }
}
