// Same validated client and ticket cache for both attempts. No 0-RTT API.
use anyhow::{Result, ensure};
use rustls::{
    NamedGroup, RootCertStore,
    client::{
        ClientSessionMemoryCache, ClientSessionStore, Resumption, Tls12ClientSessionValue,
        Tls13ClientSessionValue,
    },
    pki_types::{CertificateDer, ServerName, pem::PemObject},
};
use sgl_transport::ORIGIN;
use std::{pin::Pin, sync::Arc, time::Duration};
use wtransport::{
    ClientConfig, Endpoint,
    config::{DnsLookupFuture, DnsResolver},
    endpoint::ConnectOptions,
    proto::session::SessionRequest,
};

const URL: &str = "https://localhost:4433/game";

// Delegate storage to rustls. Inspect only the public early-data limit on the
// ticket actually retrieved for a subsequent handshake.
#[derive(Debug)]
struct ObservedCache(ClientSessionMemoryCache);
impl ClientSessionStore for ObservedCache {
    fn set_kx_hint(&self, name: ServerName<'static>, group: NamedGroup) {
        self.0.set_kx_hint(name, group)
    }
    fn kx_hint(&self, name: &ServerName<'_>) -> Option<NamedGroup> {
        self.0.kx_hint(name)
    }
    fn set_tls12_session(&self, name: ServerName<'static>, value: Tls12ClientSessionValue) {
        self.0.set_tls12_session(name, value)
    }
    fn tls12_session(&self, name: &ServerName<'_>) -> Option<Tls12ClientSessionValue> {
        self.0.tls12_session(name)
    }
    fn remove_tls12_session(&self, name: &ServerName<'static>) {
        self.0.remove_tls12_session(name)
    }
    fn insert_tls13_ticket(&self, name: ServerName<'static>, value: Tls13ClientSessionValue) {
        self.0.insert_tls13_ticket(name, value)
    }
    fn take_tls13_ticket(&self, name: &ServerName<'static>) -> Option<Tls13ClientSessionValue> {
        let value = self.0.take_tls13_ticket(name)?;
        println!(
            "event=resume_offer max_early_data={}",
            value.max_early_data_size()
        );
        Some(value)
    }
}
#[derive(Debug)]
struct Local;

impl DnsResolver for Local {
    fn resolve(&self, host: &str) -> Pin<Box<dyn DnsLookupFuture>> {
        assert_eq!(host, "localhost:4433");
        Box::pin(async { Ok(Some(([127, 0, 0, 1], 4433).into())) })
    }
}

async fn check() -> Result<()> {
    let mut ca = RootCertStore::empty();
    ca.add(CertificateDer::from_pem_file(
        "local-data/certs/quic-s2/trusted/ca.pem",
    )?)?;
    let mut tls = wtransport::tls::client::build_default_tls_config(Arc::new(ca.clone()), None);
    tls.enable_early_data = false;
    tls.resumption = Resumption::store(Arc::new(ObservedCache(ClientSessionMemoryCache::new(8))));
    let config = ClientConfig::builder()
        .with_bind_address(([127, 0, 0, 1], 0).into())
        .with_custom_tls(tls)
        .dns_resolver(Local)
        .build();
    let client = Endpoint::client(config)?;
    let request = || {
        ConnectOptions::builder(URL)
            .add_header("origin", ORIGIN)
            .build()
    };
    for id in [3101_u32, 3102] {
        let c = client.connect(request()).await?;
        let (mut write, mut read) = c.open_bi().await?.await?;
        write.write_all(&id.to_be_bytes()).await?;
        write.finish().await?;
        let mut data = [0; 4];
        read.read_exact(&mut data).await?;
        ensure!(data == id.to_be_bytes(), "wrong reply");
        c.close(0u32.into(), b"done");
        println!("event=echo id={id} early_data=false");
    }
    // wtransport has a one-slot incoming CONNECT queue. Only the first
    // session may be dispatched. Check the original remains usable.
    let c = client.connect(request()).await?;
    let mut extra = SessionRequest::new(URL)?;
    extra.insert("origin", ORIGIN)?;
    let frame = extra.headers().generate_frame();
    let mut buf = Vec::new();
    frame.write(&mut buf).unwrap();
    let (mut out, mut input) = c.quic_connection().open_bi().await?;
    out.write_all(&buf).await?;
    let stream = wtransport::StreamId::new(wtransport::VarInt::try_from_u64(out.id().into())?);
    let session = wtransport::SessionId::try_from_session_stream(stream)?;
    let (mut foreign, _rx) = c.quic_connection().open_bi().await?;
    let mut header = Vec::new();
    wtransport::proto::frame::Frame::new_webtransport(session)
        .write(&mut header)
        .unwrap();
    foreign.write_all(&header).await?;
    let stopped = foreign.stopped().await?;
    let expected = wtransport::proto::error::ErrorCode::BufferedStreamRejected.to_code();
    ensure!(
        stopped.map(u64::from) == Some(expected.into()),
        "missing foreign stream rejection"
    );
    println!("event=foreign_stream rejected=BufferedStreamRejected");
    let (mut write, mut read) = c.open_bi().await?.await?;
    write.write_all(&3103u32.to_be_bytes()).await?;
    write.finish().await?;
    let mut data = [0; 4];
    read.read_exact(&mut data).await?;
    ensure!(u32::from_be_bytes(data) == 3103, "primary session lost");
    let mut byte = [0; 1];
    let result = tokio::time::timeout(Duration::from_millis(500), input.read(&mut byte)).await;
    ensure!(
        !matches!(result, Ok(Ok(Some(_)))),
        "extra CONNECT received a response"
    );
    println!(
        "event=extra_connect pending={} primary=3103",
        result.is_err()
    );
    c.close(0u32.into(), b"done");
    client.wait_idle().await;
    #[allow(deprecated, reason = "test S2 ring configuration")]
    let mut p = rustls::crypto::ring::default_provider();
    p.cipher_suites = vec![rustls::crypto::ring::cipher_suite::TLS13_AES_128_GCM_SHA256];
    let mut tls = rustls::ClientConfig::builder_with_provider(Arc::new(p))
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_root_certificates(ca)
        .with_no_client_auth();
    tls.alpn_protocols = vec![b"h3".to_vec()];
    let restricted = Endpoint::client(
        ClientConfig::builder()
            .with_bind_address(([127, 0, 0, 1], 0).into())
            .with_custom_tls(tls)
            .dns_resolver(Local)
            .build(),
    )?;
    ensure!(
        restricted.connect(request()).await.is_err(),
        "AES128-only offer unexpectedly accepted"
    );
    println!("event=aes128_only result=failed");
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), check()).await?
}
