// S2 only. Quinn's public handshake data lacks cipher/group. Read the pinned
// rustls ServerHello diagnostic, emit only recognized names, never raw fields.
use std::fmt::{self, Write};

#[derive(Default)]
struct Hello(String);

impl Write for Hello {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        // Decline every other trace before formatting its arguments (including tickets).
        if self.0.is_empty() && !s.starts_with("sending server hello ") {
            return Err(fmt::Error);
        }
        self.0.push_str(s);
        Ok(())
    }
}

struct Observer;
impl log::Log for Observer {
    fn enabled(&self, meta: &log::Metadata) -> bool {
        meta.target() == "rustls::server::tls13::client_hello" && meta.level() == log::Level::Trace
    }
    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let mut hello = Hello::default();
        if hello.write_fmt(*record.args()).is_err() {
            return;
        }
        let msg = hello.0;
        let version = if msg.contains("selected_version: TLSv1_3") {
            "1.3"
        } else {
            "unknown"
        };
        let suite = if msg.contains("cipher_suite: TLS13_AES_256_GCM_SHA384") {
            "TLS_AES_256_GCM_SHA384"
        } else {
            "unknown"
        };
        let group = if msg.contains("group: X25519") {
            "X25519"
        } else {
            "unknown"
        };
        // rustls extension_struct Debug omits absent fields and prints the
        // selected PSK index (never the ticket) without an Option wrapper.
        let psk = msg.contains("preshared_key: ");
        println!("event=server_hello tls={version} suite={suite} group={group} selected_psk={psk}");
    }
    fn flush(&self) {}
}

pub fn install() {
    log::set_logger(&Observer).expect("S2 observer");
    log::set_max_level(log::LevelFilter::Trace);
}
