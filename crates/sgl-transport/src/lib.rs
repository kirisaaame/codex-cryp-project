mod chat;
pub mod frame;
mod isolation;
pub mod lan;
mod server;
mod session;
pub use chat::ChatWrite;
pub use server::Server;
#[cfg(feature = "s9-timing")]
pub use session::s9_timing_requested;
pub use session::{ConnectionContext, Handler, Peer, SendError};
pub use sgl_protocol::ChatFrame;
#[cfg(test)]
mod session_tests;

use anyhow::{Context, Result, ensure};
use rustls::{
    crypto::ring::{self, cipher_suite, kx_group},
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
};
use std::{net::SocketAddr, path::Path, sync::Arc, time::Duration};
use wtransport::{
    ServerConfig,
    quinn::{self, crypto::rustls::QuicServerConfig},
};

pub const ORIGIN: &str = "https://localhost:3000";
pub const PATH: &str = "/game";
pub const CHAT_PATH: &str = "/game-chat";

pub fn allowed(port: u16, authority: &str, path: &str, origin: Option<&str>) -> bool {
    allowed_from(ORIGIN, port, authority, path, origin)
}

fn allowed_from(page: &str, port: u16, authority: &str, path: &str, origin: Option<&str>) -> bool {
    authority == format!("localhost:{port}")
        && matches!(path, PATH | CHAT_PATH)
        && origin == Some(page)
}

#[allow(deprecated, reason = "S2 requires X25519 and pins the S1 ring backend")]
fn provider() -> rustls::crypto::CryptoProvider {
    rustls::crypto::CryptoProvider {
        cipher_suites: vec![
            cipher_suite::TLS13_AES_256_GCM_SHA384,
            cipher_suite::TLS13_AES_128_GCM_SHA256,
        ],
        kx_groups: vec![kx_group::X25519],
        ..ring::default_provider()
    }
}

// rustls 0.23.49 requires AES-128 in the provider for QUIC Initial. Require
// an AES-256 offer even on resumption, and select in server preference order.
#[derive(Debug)]
struct RequireAes256(Arc<dyn rustls::server::ResolvesServerCert>, bool);

impl rustls::server::ResolvesServerCert for RequireAes256 {
    fn resolve(
        &self,
        hello: rustls::server::ClientHello<'_>,
    ) -> Option<Arc<rustls::sign::CertifiedKey>> {
        if !hello
            .cipher_suites()
            .contains(&rustls::CipherSuite::TLS13_AES_256_GCM_SHA384)
        {
            return None;
        }
        let key = self.0.resolve(hello)?;
        if self.1 {
            let hash = isolation::digest(key.cert.first()?);
            println!("event=cert_selected sha256={hash}");
        }
        Some(key)
    }
}

/// Restrict application traffic separately from the QUIC v1 Initial suite.
pub fn server_config(addr: SocketAddr, dir: &Path, idle: Duration) -> Result<ServerConfig> {
    ensure!(addr.ip().is_loopback(), "loopback only");
    let cert =
        CertificateDer::from_pem_file(dir.join("server.pem")).context("server certificate")?;
    let key =
        PrivateKeyDer::from_pem_file(dir.join("server-key.pem")).context("server private key")?;
    config_with_key(addr, idle, cert, key, false)
}

fn config_with_key(
    addr: SocketAddr,
    idle: Duration,
    cert: CertificateDer<'static>,
    key: PrivateKeyDer<'static>,
    isolated: bool,
) -> Result<ServerConfig> {
    let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(provider()))
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)?;
    tls.alpn_protocols = vec![b"h3".to_vec()];
    tls.max_early_data_size = 0;
    tls.ignore_client_order = true;
    tls.cert_resolver = Arc::new(RequireAes256(tls.cert_resolver, isolated));
    let crypto = QuicServerConfig::try_from(tls)?;
    let mut config = quinn::ServerConfig::with_crypto(Arc::new(crypto));
    let mut transport = quinn::TransportConfig::default();
    transport.max_idle_timeout(Some(idle.try_into()?));
    if idle > Duration::from_secs(5) {
        transport.keep_alive_interval(Some(Duration::from_secs(5)));
    }
    config
        .transport_config(Arc::new(transport))
        .migration(false);
    Ok(ServerConfig::builder()
        .with_bind_address(addr)
        .build_with_quic_config(config))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restricts_peer_and_origin() {
        let valid = Some(ORIGIN);
        assert!(allowed(4433, "localhost:4433", PATH, valid));
        assert!(!allowed(4433, "localhost:4433", PATH, None));
        assert!(!allowed(
            4433,
            "localhost:4433",
            PATH,
            Some("http://localhost:3000")
        ));
        assert!(!allowed(4433, "localhost:4433", "/game?x=1", valid));
        assert!(!allowed(4433, "other:4433", PATH, valid));
        assert!(!allowed(4433, "localhost:4434", PATH, valid));
        let page = "https://localhost:50301";
        assert!(allowed_from(
            page,
            50302,
            "localhost:50302",
            PATH,
            Some(page)
        ));
        assert!(!allowed_from(page, 50302, "localhost:50302", PATH, valid));
        assert!(!allowed_from(
            page,
            50302,
            "localhost:4433",
            PATH,
            Some(page)
        ));
        assert!(
            server_config(
                "0.0.0.0:4433".parse().unwrap(),
                Path::new("."),
                Duration::from_secs(5)
            )
            .unwrap_err()
            .to_string()
            .contains("loopback")
        );
    }

    #[test]
    fn server_prefers_aes256_and_retains_initial_suite() {
        let p = provider();
        assert_eq!(p.cipher_suites.len(), 2);
        assert_eq!(
            p.cipher_suites[1].suite(),
            rustls::CipherSuite::TLS13_AES_128_GCM_SHA256
        );
        assert_eq!(
            p.cipher_suites[0].suite(),
            rustls::CipherSuite::TLS13_AES_256_GCM_SHA384
        );
        assert_eq!(p.kx_groups.len(), 1);
        assert_eq!(p.kx_groups[0].name(), rustls::NamedGroup::X25519);
    }
}
