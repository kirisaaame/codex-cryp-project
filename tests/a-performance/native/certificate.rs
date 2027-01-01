//! A standalone loopback check, not a replacement for the combined S9 run.
use anyhow::Result;
use rustls::pki_types::{CertificateDer, pem::PemObject};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};
use wtransport::{
    ClientConfig, Endpoint,
    endpoint::ConnectOptions,
    error::{ConnectingError, ConnectionError},
};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let ca = CertificateDer::from_pem_file("local-data/certs/quic-s2-v2/trusted/ca.pem")?;
    let mut roots = rustls::RootCertStore::empty();
    roots.add(ca)?;
    let roots = Arc::new(roots);
    let rounds = match std::env::args().nth(1).as_deref() {
        Some("control") => 0,
        Some("sample") => 5,
        _ => anyhow::bail!("expected control or sample"),
    };
    let clock = Instant::now();
    for round in 1..=rounds.max(1) {
        for index in 1..=if rounds == 0 { 1 } else { 100 } {
            let mut tls = wtransport::tls::client::build_default_tls_config(roots.clone(), None);
            tls.enable_early_data = false;
            tls.resumption = rustls::client::Resumption::disabled();
            let endpoint = Endpoint::client(
                ClientConfig::builder()
                    .with_bind_default()
                    .with_custom_tls(tls)
                    .build(),
            )?;
            let options = ConnectOptions::builder("https://localhost:4433/game")
                .add_header("origin", "https://localhost:3000")
                .build();
            let start = clock.elapsed().as_micros();
            let result = timeout(Duration::from_secs(4), endpoint.connect(options)).await;
            let outcome = match result {
                Ok(Ok(conn)) => {
                    conn.close(0u32.into(), b"");
                    "connected"
                }
                Ok(Err(ConnectingError::ConnectionError(ConnectionError::QuicProto(err)))) => {
                    let reason = err.to_string();
                    if reason.contains("UnknownIssuer") {
                        "cert_untrusted"
                    } else if reason.contains("NotValidForName") {
                        "cert_hostname"
                    } else {
                        "other"
                    }
                }
                Err(_) | Ok(Err(ConnectingError::ConnectionError(ConnectionError::TimedOut))) => {
                    "timeout"
                }
                _ => "other",
            };
            endpoint.close(0u32.into(), b"");
            let end = clock.elapsed().as_micros();
            println!("{round} {index} {outcome} {start} {end}");
            timeout(Duration::from_secs(3), endpoint.wait_idle()).await?;
            sleep(Duration::from_millis(60)).await;
        }
    }
    Ok(())
}
