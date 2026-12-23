use crate::frame::{self, LIMIT};
use anyhow::{Result, bail, ensure};
use sgl_protocol::{self as protocol, Action, Body, Reply, Request, Uuid};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    time::{Instant, sleep_until, timeout, timeout_at},
};
use wtransport::{Connection, RecvStream, SendStream};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ConnectionContext {
    pub server_instance_id: Uuid,
    pub connection_id: Uuid,
}

/// Synchronous handoff only. Enqueue work without waiting for room or network I/O.
pub trait Handler: Send + Sync + 'static {
    /// One validated non-Hello request. Clone the peer to address this connection later.
    fn handle(&self, peer: &Peer, request: Request);
    /// Once per accepted session, including cancellation before Hello.
    fn disconnected(&self, context: ConnectionContext);
}

#[derive(Debug, PartialEq, Eq)]
pub enum SendError {
    Full,
    Closed,
}
impl std::fmt::Display for SendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "session output {self:?}")
    }
}
impl std::error::Error for SendError {}

type Outgoing = (Option<Uuid>, Body);
struct Outbox {
    output: mpsc::Sender<Outgoing>,
    stop: oneshot::Sender<Result<()>>,
}

#[derive(Clone)]
pub struct Peer {
    context: ConnectionContext,
    outbox: Arc<Mutex<Option<Outbox>>>,
}

impl Peer {
    pub fn context(&self) -> ConnectionContext {
        self.context
    }

    /// Atomic with respect to fatal replies and close. Success means queued only.
    pub fn send(&self, command_id: Option<Uuid>, body: Body) -> Result<(), SendError> {
        let mut slot = self.outbox.lock().unwrap();
        let outbox = slot.as_ref().ok_or(SendError::Closed)?;
        let fatal = matches!(body, Body::ProtocolError { fatal: true, .. });
        let result = outbox
            .output
            .try_send((command_id, body))
            .map_err(|e| match e {
                mpsc::error::TrySendError::Full(_) => SendError::Full,
                mpsc::error::TrySendError::Closed(_) => SendError::Closed,
            });
        if fatal || result.is_err() {
            let outbox = slot.take().unwrap();
            let _ = outbox.stop.send(if result.is_ok() {
                Ok(())
            } else {
                Err(anyhow::anyhow!("output unavailable"))
            });
        }
        result
    }

    fn close(&self) {
        self.outbox.lock().unwrap().take();
    }
}

struct Session {
    peer: Peer,
    handler: Arc<dyn Handler>,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.peer.close();
        self.handler.disconnected(self.peer.context);
    }
}

fn error(code: &'static str, stage: &'static str, fatal: bool) -> Body {
    Body::ProtocolError {
        code,
        stage,
        fatal,
        events: vec![],
    }
}

impl Session {
    fn dispatch(&self, req: Request, hello: &mut bool) -> Result<()> {
        let id = req.id();
        let ctx = self.peer.context;
        let body = match req {
            Request::Game(c) if matches!(c.action, Action::Hello { .. }) => {
                if *hello {
                    error("UNEXPECTED_MESSAGE", "session", false)
                } else {
                    *hello = true;
                    Body::HelloAck {
                        connection_id: ctx.connection_id,
                        ruleset_version: "coop-demo-v1",
                        scenario: "normal",
                        experiment_run_id: None,
                    }
                }
            }
            _ if !*hello => error("HELLO_REQUIRED", "session", true),
            Request::Game(c) if c.server_instance_id != Some(ctx.server_instance_id) => {
                error("INSTANCE_MISMATCH", "session", false)
            }
            _ => {
                self.handler.handle(&self.peer, req);
                return Ok(());
            }
        };
        self.peer.send(Some(id), body)?;
        Ok(())
    }

    async fn process(
        &self,
        mut input: mpsc::Receiver<(String, bool)>,
        mut stopped: oneshot::Receiver<Result<()>>,
        first: Instant,
        after_hello: Option<Duration>,
    ) -> Result<()> {
        let mut deadline = Some(first);
        let mut hello = false;
        let mut errors = 0;
        loop {
            // A fatal reply (even from another task) must be the last one.
            let next = tokio::select! {
                biased;
                result = &mut stopped => return result?,
                _ = sleep_until(deadline.unwrap_or(first)), if deadline.is_some() => bail!("session deadline"),
                next = input.recv() => next,
            };
            let Some((text, limited)) = next else {
                return Ok(());
            };
            if limited {
                self.peer
                    .send(None, error("RATE_LIMITED", "session", false))?;
            } else {
                match protocol::decode(&text) {
                    Ok(req) => {
                        errors = 0;
                        let greeted = hello;
                        self.dispatch(req, &mut hello)?;
                        if !greeted && hello {
                            deadline = after_hello.map(|d| Instant::now() + d);
                        }
                    }
                    Err(fault) => {
                        errors += 1;
                        let version = fault.code == "UNSUPPORTED_VERSION";
                        self.peer.send(
                            fault.id,
                            error(
                                fault.code,
                                if version { "version" } else { "decode" },
                                version || errors >= 3,
                            ),
                        )?;
                    }
                }
            }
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

async fn write_loop(
    mut tx: SendStream,
    mut output: mpsc::Receiver<Outgoing>,
    instance: Uuid,
    session: u64,
) -> Result<()> {
    let mut seq = 0;
    while let Some((command_id, body)) = output.recv().await {
        seq += 1;
        let (code, fatal) = match body {
            Body::HelloAck { .. } => ("HelloAck", false),
            Body::ProtocolError { code, fatal, .. } => (code, fatal),
        };
        let reply = Reply {
            protocol_version: 1,
            server_instance_id: instance,
            message_seq: seq,
            command_id,
            body,
        };
        let text = protocol::encode(&reply).ok_or_else(|| anyhow::anyhow!("invalid reply"))?;
        println!(
            "session={session} event=queued seq={seq} code={code} fatal={fatal} id={}",
            command_id.map_or_else(|| "null".into(), |id| id.to_string())
        );
        frame::write(&mut tx, &text).await?;
    }
    timeout(LIMIT, tx.finish()).await??;
    Ok(())
}

// Construct the guard before polling so even a forbidden uni/datagram racing
// the first application stream produces exactly one disconnect.
pub(crate) fn run(
    conn: Connection,
    instance: Uuid,
    session: u64,
    handler: Arc<dyn Handler>,
    after_hello: Option<Duration>,
) -> impl Future<Output = Result<()>> {
    let context = ConnectionContext {
        server_instance_id: instance,
        connection_id: Uuid::new_v4(),
    };
    let (output, recv) = mpsc::channel(frame::OUTPUT);
    let (stop, stopped) = oneshot::channel();
    let peer = Peer {
        context,
        outbox: Arc::new(Mutex::new(Some(Outbox { output, stop }))),
    };
    let live = Session { peer, handler };
    async move {
        let deadline = Instant::now() + LIMIT;
        let (tx, mut rx) = timeout_at(deadline, conn.accept_bi()).await??;
        ensure!(!rx.quic_stream().is_0rtt(), "early stream");
        println!(
            "session={session} event=stream early=false connection_id={}",
            context.connection_id
        );
        let (send, input) = mpsc::channel(frame::INPUT);
        // Retain rx until the writer has acknowledged FIN. Dropping it while
        // draining a fatal reply sends STOP_SENDING too early for Firefox.
        let process = async {
            let dispatch = live.process(input, stopped, deadline, after_hello);
            tokio::pin!(dispatch);
            tokio::select! {
                result = read_loop(&mut rx, send, session) => { result?; dispatch.await? }
                result = &mut dispatch => result?,
            }
            live.peer.close();
            Ok::<_, anyhow::Error>(())
        };
        let exchange = async {
            tokio::try_join!(process, write_loop(tx, recv, instance, session))?;
            Ok(())
        };
        tokio::select! {
            biased;
            Ok(_) = conn.accept_bi() => {
                println!("session={session} event=rejected field=second_bi");
                bail!("second stream")
            }
            result = exchange => result,
        }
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
