//! One independent v1 connection. Only metadata goes to stdout.
use crate::common;
use anyhow::{Context, Result, ensure};
use rustls::{
    RootCertStore,
    pki_types::{CertificateDer, pem::PemObject},
};
use serde_json::{Value, json};
use sgl_protocol::Uuid;
use sgl_transport::{ConnectionContext, frame};
use std::sync::Arc;
use tokio::time::timeout;
use wtransport::{
    Connection, Endpoint, RecvStream, SendStream, endpoint::endpoint_side, quinn::TransportConfig,
};

pub struct Client {
    pub name: &'static str,
    pub ctx: ConnectionContext,
    pub connection: Connection,
    _endpoint: Endpoint<endpoint_side::Client>,
    tx: SendStream,
    rx: RecvStream,
    seq: u64,
}

pub struct Attempt {
    id: Uuid,
    command: Uuid,
}

async fn receive(rx: &mut RecvStream, seq: u64) -> Result<Value> {
    let text = timeout(frame::LIMIT, frame::read(rx))
        .await??
        .context("unexpected FIN")?;
    ensure!(sgl_protocol::valid_reply(&text), "invalid reply");
    let reply: Value = serde_json::from_str(&text)?;
    ensure!(reply["message_seq"] == seq, "unexpected message sequence");
    Ok(reply)
}

impl Client {
    pub async fn connect(name: &'static str, window: Option<u32>) -> Result<Self> {
        let mut roots = RootCertStore::empty();
        roots.add(CertificateDer::from_pem_file(
            "local-data/certs/quic/ca.pem",
        )?)?;
        let tls = wtransport::tls::client::build_default_tls_config(Arc::new(roots), None);
        let mut transport = TransportConfig::default();
        if let Some(bytes) = window {
            transport.stream_receive_window(bytes.into());
        }
        let endpoint = common::endpoint(tls, transport)?;
        let connection = timeout(frame::LIMIT, endpoint.connect(common::request())).await??;
        let (mut tx, mut rx) = connection.open_bi().await?.await?;
        let command = Uuid::new_v4();
        let attempt = Uuid::new_v4();
        let hello = json!({
            "protocol_version": 1, "type": "Hello", "command_id": command,
            "server_instance_id": null, "room_id": null, "battle_id": null, "round": null,
            "payload": { "client_version": "dual-check" }
        });
        frame::write(&mut tx, &hello.to_string()).await?;
        let ack = receive(&mut rx, 1).await?;
        ensure!(
            ack["type"] == "HelloAck" && ack["command_id"] == json!(command),
            "unmatched Hello"
        );
        let ctx = ConnectionContext {
            server_instance_id: serde_json::from_value(ack["server_instance_id"].clone())?,
            connection_id: serde_json::from_value(ack["payload"]["connection_id"].clone())?,
        };
        println!(
            "{}",
            json!({
                "event":"hello", "client":name, "connection_id":ctx.connection_id,
                "server_instance_id":ctx.server_instance_id, "command_id":command, "attempt_id":attempt,
                "message_seq":1, "code":"HelloAck"
            })
        );
        Ok(Self {
            name,
            ctx,
            connection,
            _endpoint: endpoint,
            tx,
            rx,
            seq: 1,
        })
    }

    // The wire text stays immutable across retries. attempt_id is local only.
    pub async fn send(&mut self, phase: &str, wire: &str) -> Result<Attempt> {
        let request =
            sgl_protocol::decode(wire).map_err(|e| anyhow::anyhow!("invalid input: {}", e.code))?;
        let attempt = Attempt {
            id: Uuid::new_v4(),
            command: request.id(),
        };
        frame::write(&mut self.tx, wire).await?;
        println!(
            "{}",
            json!({
                "event":"sent", "client":self.name, "phase":phase, "connection_id":self.ctx.connection_id,
                "command_id":attempt.command, "attempt_id":attempt.id
            })
        );
        Ok(attempt)
    }

    // Room tests can also consume unsolicited StateUpdate messages here.
    pub async fn read(&mut self) -> Result<Value> {
        let reply = receive(&mut self.rx, self.seq + 1).await?;
        ensure!(
            reply["server_instance_id"] == json!(self.ctx.server_instance_id),
            "instance changed"
        );
        self.seq += 1;
        Ok(reply)
    }

    pub async fn receipt(&mut self, attempt: Attempt) -> Result<Value> {
        let reply = self.read().await?;
        ensure!(
            reply["command_id"] == json!(attempt.command),
            "wrong command on {}",
            self.name
        );
        let code = reply["payload"]["code"]
            .as_str()
            .or(reply["type"].as_str())
            .context("missing type")?;
        println!(
            "{}",
            json!({
                "event":"reply", "client":self.name, "connection_id":self.ctx.connection_id,
                "command_id":attempt.command, "attempt_id":attempt.id, "message_seq":self.seq, "code":code
            })
        );
        Ok(reply)
    }

    pub async fn finish(mut self) -> Result<()> {
        self.tx.finish().await?;
        ensure!(
            frame::read(&mut self.rx).await?.is_none(),
            "extra reply before FIN"
        );
        self.connection.closed().await;
        println!(
            "{}",
            json!({"event":"fin","client":self.name,"connection_id":self.ctx.connection_id})
        );
        Ok(())
    }
}
