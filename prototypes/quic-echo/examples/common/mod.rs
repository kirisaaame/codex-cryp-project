use anyhow::Result;
use sgl_transport::ORIGIN;
use std::pin::Pin;
use wtransport::{
    ClientConfig, Endpoint,
    config::{DnsLookupFuture, DnsResolver},
    endpoint::{ConnectOptions, endpoint_side},
    quinn::TransportConfig,
};

pub const URL: &str = "https://localhost:4433/game";

#[derive(Debug)]
struct Local;

impl DnsResolver for Local {
    fn resolve(&self, host: &str) -> Pin<Box<dyn DnsLookupFuture>> {
        assert_eq!(host, "localhost:4433");
        Box::pin(async { Ok(Some(([127, 0, 0, 1], 4433).into())) })
    }
}

pub fn endpoint(
    mut tls: rustls::ClientConfig,
    transport: TransportConfig,
) -> Result<Endpoint<endpoint_side::Client>> {
    tls.enable_early_data = false;
    let config = ClientConfig::builder()
        .with_bind_address(([127, 0, 0, 1], 0).into())
        .with_custom_tls_and_transport(tls, transport)
        .dns_resolver(Local)
        .build();
    Ok(Endpoint::client(config)?)
}

pub fn request() -> ConnectOptions {
    ConnectOptions::builder(URL)
        .add_header("origin", ORIGIN)
        .build()
}
