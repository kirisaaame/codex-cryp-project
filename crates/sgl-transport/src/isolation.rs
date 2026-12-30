//! Child-only opt-in. No user-supplied host, trust root or arbitrary leaf path.
use super::{CertificateDer, PrivateKeyDer, Server, config_with_key};
use anyhow::{Result, bail, ensure};
use rustls::pki_types::pem::PemObject;
use sgl_protocol::Uuid;
use sha2::{Digest, Sha256};
use std::{path::Path, time::Duration};

pub(super) fn digest(cert: &CertificateDer<'_>) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(cert) {
        write!(hex, "{byte:02x}").unwrap();
    }
    hex
}

fn parse<'a>(spec: &'a str, dir: &Path) -> Result<(u16, Uuid, &'a str, &'a str)> {
    let mut fields = spec.split(',');
    let page = fields.next().unwrap_or_default().parse::<u16>()?;
    let run = Uuid::parse_str(fields.next().unwrap_or_default())?;
    let scenario = fields.next().unwrap_or_default();
    let fixture = fields.next().unwrap_or_default();
    ensure!(page != 0 && page != 443 && fields.next().is_none() && run.get_version_num() == 4);
    match (scenario, fixture) {
        ("normal" | "duplicate_request" | "forged_value", "trusted")
        | ("cert_untrusted", "untrusted")
        | ("cert_hostname", "hostname") => (),
        // S7-06 process tests only. No additional game scenario or client option.
        ("normal", "expired" | "future" | "corrupt" | "mismatch") => (),
        _ => bail!("unknown isolation preset"),
    }
    ensure!(dir == Path::new("local-data/certs/quic-s2-v2").join(fixture));
    Ok((page, run, scenario, fixture))
}

pub(super) fn bind(
    spec: &str,
    dir: &Path,
    idle: Duration,
    mut checkpoint: impl FnMut(&'static str, Option<u16>) -> Result<()>,
) -> Result<Server> {
    checkpoint("isolation_start", None)?;
    let (page, run, scenario, fixture) = parse(spec, dir)?;
    checkpoint("cert_load_start", None)?;
    let cert = CertificateDer::from_pem_file(dir.join("server.pem")).inspect_err(|_| {
        println!("event=startup_error reason=certificate_io");
    })?;
    checkpoint("key_load_start", None)?;
    let key = PrivateKeyDer::from_pem_file(dir.join("server-key.pem"))?;
    let fingerprint = digest(&cert);
    checkpoint("isolation_ready", None)?;
    let server = Server::bind_endpoints(
        0,
        |addr| {
            config_with_key(addr, idle, cert.clone(), key.clone_key(), true).inspect_err(|error| {
                if let Some(rustls::Error::InconsistentKeys(_)) =
                    error.downcast_ref::<rustls::Error>()
                {
                    println!("event=startup_error reason=key_mismatch");
                }
            })
        },
        checkpoint,
    )?
    .with_page_port(page)?;
    let port = server.port();
    println!(
        "event=isolation run_id={run} scenario={scenario} fixture={fixture} page_port={page} udp_port={port} sha256={fingerprint}"
    );
    Ok(server)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_isolation_to_matching_presets() {
        let root = Path::new("local-data/certs/quic-s2-v2/trusted");
        let run = Uuid::new_v4();
        let ok = format!("4321,{run},duplicate_request,trusted");
        assert_eq!(parse(&ok, root).unwrap().1, run);
        assert!(parse(&ok, Path::new("outside/trusted")).is_err());
        for bad in ["0", "443", "65536", "example.com"] {
            assert!(parse(&ok.replace("4321,", &format!("{bad},")), root).is_err());
        }
        for bad in ["cert_hostname", "cert_untrusted", "other", "normal,extra"] {
            assert!(parse(&ok.replace("duplicate_request", bad), root).is_err());
        }
    }
}
