//! S3 exercises the wire contract. No room is created in this process.
use anyhow::{Result, bail, ensure};
use sgl_protocol::{self as protocol, Action, Body, Reply, Request, Uuid};
use sgl_transport::frame::{self, LIMIT};
use std::time::Duration;
use tokio::{
    sync::mpsc,
    time::{Instant, timeout, timeout_at},
};
use wtransport::{Connection, RecvStream, SendStream};

struct ConnectionContext {
    instance: Uuid,
    id: Uuid,
    seq: u64,
    hello: bool,
    errors: u8,
}

fn error(code: &'static str, stage: &'static str, fatal: bool) -> Body {
    Body::ProtocolError {
        code,
        stage,
        fatal,
        events: vec![],
    }
}

impl ConnectionContext {
    fn handle(&mut self, req: Request) -> Body {
        match req {
            Request::Game(c) if matches!(c.action, Action::Hello { .. }) => {
                if self.hello {
                    return error("UNEXPECTED_MESSAGE", "session", false);
                }
                self.hello = true;
                Body::HelloAck {
                    connection_id: self.id,
                    ruleset_version: "coop-demo-v1",
                    scenario: "normal",
                    experiment_run_id: None,
                }
            }
            _ if !self.hello => error("HELLO_REQUIRED", "session", true),
            Request::Game(c) if c.server_instance_id != Some(self.instance) => {
                error("INSTANCE_MISMATCH", "session", false)
            }
            Request::Game(c) if !matches!(c.action, Action::JoinRoom { .. }) => {
                error("NOT_JOINED", "session", false)
            }
            // The room service and legacy Node TLS probe are deliberately absent.
            _ => error("SERVER_BUSY", "session", false),
        }
    }

    fn reply(&mut self, text: &str, limited: bool) -> Reply {
        let (command_id, body) = if limited {
            (None, error("RATE_LIMITED", "session", false))
        } else {
            match protocol::decode(text) {
                Ok(req) => {
                    self.errors = 0;
                    (Some(req.id()), self.handle(req))
                }
                Err(fault) => {
                    self.errors += 1;
                    let version = fault.code == "UNSUPPORTED_VERSION";
                    (
                        fault.id,
                        error(
                            fault.code,
                            if version { "version" } else { "decode" },
                            version || self.errors >= 3,
                        ),
                    )
                }
            }
        };
        self.seq += 1;
        Reply {
            protocol_version: 1,
            server_instance_id: self.instance,
            message_seq: self.seq,
            command_id,
            body,
        }
    }
}

struct Rate {
    tokens: f64,
    last: Instant,
    excess: Option<Instant>,
}
impl Rate {
    fn limited(&mut self, now: Instant) -> Result<bool> {
        let refill = (now - self.last).as_secs_f64() * 20.;
        self.last = now;
        self.tokens = (self.tokens + refill).min(40.);
        if self.tokens >= 1. {
            self.tokens -= 1.;
            if self.tokens >= 1. {
                self.excess = None;
            }
            return Ok(false);
        }
        ensure!(
            now - *self.excess.get_or_insert(now) < LIMIT,
            "sustained rate limit"
        );
        Ok(true)
    }
}

async fn read_loop(
    rx: &mut RecvStream,
    input: mpsc::Sender<(String, bool)>,
    session: u64,
) -> Result<()> {
    let mut rate = Rate {
        tokens: 40.,
        last: Instant::now(),
        excess: None,
    };
    loop {
        match frame::read(rx).await {
            Ok(Some(text)) => {
                let limited = rate.limited(Instant::now())?;
                input
                    .send((text, limited))
                    .await
                    .map_err(|_| anyhow::anyhow!("input closed"))?;
            }
            Ok(None) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::ConnectionReset => return Ok(()),
            Err(err) => {
                println!("session={session} event=frame_error kind={:?}", err.kind());
                return Err(err.into());
            }
        }
    }
}

async fn write_loop(mut tx: SendStream, mut output: mpsc::Receiver<String>) -> Result<()> {
    while let Some(text) = output.recv().await {
        frame::write(&mut tx, &text).await?;
    }
    timeout(LIMIT, tx.finish()).await??;
    Ok(())
}

async fn dispatch(
    mut ctx: ConnectionContext,
    mut input: mpsc::Receiver<(String, bool)>,
    output: mpsc::Sender<String>,
    mut deadline: Instant,
    session: u64,
) -> Result<()> {
    loop {
        let Some((text, limited)) = timeout_at(deadline, input.recv()).await? else {
            break;
        };
        let greeted = ctx.hello;
        let reply = ctx.reply(&text, limited);
        if !greeted && ctx.hello {
            deadline = Instant::now() + Duration::from_secs(10);
        }
        let (code, fatal) = match reply.body {
            Body::HelloAck { .. } => ("HelloAck", false),
            Body::ProtocolError { code, fatal, .. } => (code, fatal),
        };
        let text = protocol::encode(&reply).ok_or_else(|| anyhow::anyhow!("invalid reply"))?;
        output
            .try_send(text)
            .map_err(|_| anyhow::anyhow!("output unavailable"))?;
        println!(
            "session={session} event=queued seq={} code={code} fatal={fatal} id={}",
            ctx.seq,
            reply
                .command_id
                .map_or_else(|| "null".into(), |id| id.to_string())
        );
        if fatal {
            break;
        }
    }
    Ok(())
}

pub async fn run(conn: &Connection, instance: Uuid, session: u64) -> Result<()> {
    let deadline = Instant::now() + LIMIT;
    let (tx, mut rx) = timeout_at(deadline, conn.accept_bi()).await??;
    ensure!(!rx.quic_stream().is_0rtt(), "early stream");
    let ctx = ConnectionContext {
        instance,
        id: Uuid::new_v4(),
        seq: 0,
        hello: false,
        errors: 0,
    };
    println!(
        "session={session} event=stream early=false connection_id={}",
        ctx.id
    );
    let (send, input) = mpsc::channel(frame::INPUT);
    let (output, recv) = mpsc::channel(frame::OUTPUT);
    // Dropping the other futures on any failure cancels both halves. When
    // dispatch finishes normally, drain queued replies before closing.
    let process = async {
        // Retain the receive half until FIN is acknowledged. Dropping it early
        // sends STOP_SENDING while Firefox is still reading the fatal response.
        let reader = read_loop(&mut rx, send, session);
        let handler = dispatch(ctx, input, output, deadline, session);
        tokio::pin!(handler);
        tokio::select! {
            result = reader => { result?; handler.await }
            result = &mut handler => result,
        }
    };
    tokio::select! {
        biased;
        Ok(_) = conn.accept_bi() => {
            println!("session={session} event=rejected field=second_bi");
            bail!("second stream")
        }
        result = async { tokio::try_join!(process,write_loop(tx,recv)) } => {result?; Ok(())}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn burst_refill_and_sustained_overload() {
        let now = Instant::now();
        let mut rate = Rate {
            tokens: 40.,
            last: now,
            excess: None,
        };
        for _ in 0..40 {
            assert!(!rate.limited(now).unwrap());
        }
        assert!(rate.limited(now).unwrap());
        for n in 1..=100 {
            let t = now + Duration::from_millis(n * 50);
            assert!(!rate.limited(t).unwrap());
            if n == 100 {
                assert!(rate.limited(t).is_err());
            } else {
                assert!(rate.limited(t).unwrap());
            }
        }
    }
}
