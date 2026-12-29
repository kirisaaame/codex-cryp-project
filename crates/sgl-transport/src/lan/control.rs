use super::*;
use crate::Server;
use rustls::{
    RootCertStore,
    client::{WebPkiServerVerifier, danger::ServerCertVerifier},
    pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime, pem::PemObject},
};
use std::{
    fs::File,
    io::{BufRead, BufReader, Read, Write},
    net::Ipv4Addr,
};
use tokio::time::timeout;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Boot {
        address: Ipv4Addr,
        page_port: u16,
        ca: String,
        cert: String,
        key: String,
    },
    Issue(Issue),
    Revoke {
        server_instance_id: Uuid,
        reservation_id: Uuid,
    },
    Stop,
}

// Blocking inherited descriptors only. Bound both line length and queue depth.
// A missing parent must not leave a blocking Tokio task keeping the process alive.
fn read_commands(input: File, send: mpsc::Sender<Command>) -> Result<()> {
    let mut reader = BufReader::new(input);
    loop {
        let mut line = Zeroizing::new(Vec::new());
        (&mut reader).take(16384).read_until(b'\n', &mut line)?;
        ensure!(line.last() == Some(&b'\n'));
        send.blocking_send(serde_json::from_slice(&line)?)
            .map_err(|_| anyhow::anyhow!("closed"))?;
    }
}

fn write_events(mut output: File, mut events: mpsc::Receiver<Event>) -> Result<()> {
    while let Some(event) = events.blocking_recv() {
        let mut line = Zeroizing::new(serde_json::to_vec(&event)?);
        line.push(b'\n');
        output.write_all(&line)?;
    }
    Ok(())
}

pub async fn start(
    input: File,
    output: File,
    test: bool,
) -> Result<(Server, impl Future<Output = Result<()>>)> {
    let (send, mut commands) = mpsc::channel(16);
    std::thread::spawn(move || {
        let _ = read_commands(input, send);
    });
    let Some(Command::Boot {
        address,
        page_port,
        ca,
        cert,
        key,
    }) = timeout(Duration::from_secs(5), commands.recv()).await?
    else {
        anyhow::bail!("boot required")
    };
    let key = Zeroizing::new(key);
    let (host, port) = if test {
        ensure!(cfg!(debug_assertions) && address == Ipv4Addr::LOCALHOST && page_port > 0);
        ("localhost".to_owned(), 0)
    } else {
        ensure!(address.is_private() && page_port == 3443);
        (address.to_string(), 3444)
    };
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from_pem_slice(ca.as_bytes())?)?;
    let leaf = CertificateDer::from_pem_slice(cert.as_bytes())?;
    let private = PrivateKeyDer::from_pem_slice(key.as_bytes())?;
    drop(key);
    WebPkiServerVerifier::builder_with_provider(Arc::new(roots), Arc::new(crate::provider()))
        .build()?
        .verify_server_cert(
            &leaf,
            &[],
            &ServerName::try_from(host.as_str())?,
            &[],
            UnixTime::now(),
        )?;
    let config = crate::config_with_key(
        (address, port).into(),
        Duration::from_secs(30),
        leaf,
        private,
        false,
    )?;
    let (events, rx) = mpsc::channel(32);
    let (failed, mut failure) = watch::channel(false);
    let gate = Arc::new(Gate {
        instance: Uuid::new_v4(),
        state: Mutex::default(),
        events,
        failed: failed.clone(),
    });
    let server = Server::lan(config, gate.clone(), &host, page_port)?;
    std::thread::spawn(move || {
        if write_events(output, rx).is_err() {
            failed.send_replace(true);
        }
    });
    sgl_protocol::prepare();
    gate.emit(Event::Ready {
        server_instance_id: gate.instance,
        pid: std::process::id(),
        port: server.port(),
        address,
    });
    let control = async move {
        loop {
            let cmd = tokio::select! {
                biased;
                _ = failure.changed() => anyhow::bail!("control failed"),
                cmd = commands.recv() => cmd,
            };
            match cmd {
                Some(Command::Issue(request)) => gate.issue(request)?,
                Some(Command::Revoke {
                    server_instance_id,
                    reservation_id,
                }) => {
                    ensure!(server_instance_id == gate.instance);
                    gate.revoke(reservation_id);
                }
                Some(Command::Stop) => return Ok(()),
                _ => anyhow::bail!("control closed"),
            }
        }
    };
    Ok((server, control))
}
