use crate::frame::{self, LIMIT};
use anyhow::{Result, bail, ensure};
use sgl_protocol::{self as protocol, Action, Body, Reply, Request, Uuid};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until, timeout, timeout_at},
};
use wtransport::{Connection, SendStream};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ConnectionContext {
    pub server_instance_id: Uuid,
    pub connection_id: Uuid,
}

/// Synchronous handoff only. Enqueue work without waiting for room or network I/O.
pub trait Handler: Send + Sync + 'static {
    /// Immutable local configuration, never selected by the client's first frame.
    fn experiment(&self) -> Option<(&'static str, Uuid)> {
        None
    }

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

// The handshake has its own deadline in server::accept. After admission
// only the room owner can cancel the fixed join deadline.
#[derive(Clone, Copy)]
enum Phase {
    WaitingHello(Instant),
    WaitingJoin(Instant),
    Joined,
    Draining,
    Failed,
}

type Outgoing = (Option<Uuid>, Body);
struct Outbox {
    output: mpsc::Sender<Outgoing>,
    phase: watch::Sender<Phase>,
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

    /// Call after the room has committed this connection's binding. A request
    /// by itself (even a valid JoinRoom) must not disable the deadline.
    pub fn mark_joined(&self) -> Result<(), SendError> {
        let slot = self.outbox.lock().unwrap();
        let outbox = slot.as_ref().ok_or(SendError::Closed)?;
        let phase = *outbox.phase.borrow();
        match phase {
            Phase::WaitingJoin(until) if Instant::now() < until => {
                outbox.phase.send_replace(Phase::Joined);
                Ok(())
            }
            Phase::Joined => Ok(()),
            _ => Err(SendError::Closed),
        }
    }

    /// Atomic with respect to fatal replies and close. Success means queued only.
    pub fn send(&self, command_id: Option<Uuid>, body: Body) -> Result<(), SendError> {
        let fatal = matches!(body, Body::ProtocolError { fatal: true, .. });
        self.enqueue(command_id, body, fatal)
    }

    /// Queue the final receipt (e.g. after LeaveRoom) and seal all peer handles.
    pub fn send_and_finish(&self, command_id: Option<Uuid>, body: Body) -> Result<(), SendError> {
        self.enqueue(command_id, body, true)
    }

    fn enqueue(&self, command_id: Option<Uuid>, body: Body, finish: bool) -> Result<(), SendError> {
        let mut slot = self.outbox.lock().unwrap();
        let outbox = slot.as_ref().ok_or(SendError::Closed)?;
        let result = outbox
            .output
            .try_send((command_id, body))
            .map_err(|e| match e {
                mpsc::error::TrySendError::Full(_) => SendError::Full,
                mpsc::error::TrySendError::Closed(_) => SendError::Closed,
            });
        if finish || result.is_err() {
            let outbox = slot.take().unwrap();
            outbox.phase.send_replace(if result.is_ok() {
                Phase::Draining
            } else {
                Phase::Failed
            });
        }
        result
    }

    fn close(&self) {
        self.outbox.lock().unwrap().take();
    }
}

struct Session {
    number: u64,
    peer: Peer,
    handler: Arc<dyn Handler>,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.peer.close();
        self.handler.disconnected(self.peer.context);
        println!("session={} event=disconnected", self.number);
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

fn decode_error(fault: &protocol::Fault, consecutive: u8) -> Body {
    if fault.code == "UNSUPPORTED_VERSION" {
        return error(fault.code, "version", true);
    }
    // No trusted room context exists at this point. Only correlate a command
    // if the strict decoder recovered its unambiguous UUID.
    let events = fault.id.map(|id| {
        serde_json::json!({
            "event_id": Uuid::new_v4(), "trace_id": id, "command_id": id,
            "source": "server_runtime", "producer": "server", "sequence": 0,
            "node": "decode", "outcome": "rejected", "code": fault.code,
            "explanation_key": "decode.rejected", "evidence_ref": null,
            "room_id": null, "battle_id": null
        })
    });
    Body::ProtocolError {
        code: fault.code,
        stage: "decode",
        fatal: consecutive >= 3,
        events: events.into_iter().collect(),
    }
}

impl Session {
    fn dispatch(&self, req: Request, waiting_hello: bool, join_limit: Duration) -> Result<()> {
        let id = req.id();
        let ctx = self.peer.context;
        let body = match req {
            Request::Game(c) if matches!(c.action, Action::Hello { .. }) => {
                if !waiting_hello {
                    error("UNEXPECTED_MESSAGE", "session", false)
                } else {
                    let slot = self.peer.outbox.lock().unwrap();
                    let outbox = slot.as_ref().ok_or(SendError::Closed)?;
                    outbox
                        .phase
                        .send_replace(Phase::WaitingJoin(Instant::now() + join_limit));
                    let experiment = self.handler.experiment();
                    Body::HelloAck {
                        connection_id: ctx.connection_id,
                        ruleset_version: "coop-demo-v1",
                        scenario: experiment.map_or("normal", |(name, _)| name),
                        experiment_run_id: experiment.map(|(_, id)| id),
                    }
                }
            }
            _ if waiting_hello => error("HELLO_REQUIRED", "session", true),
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
        mut phase: watch::Receiver<Phase>,
        join_limit: Duration,
    ) -> Result<()> {
        let mut errors = 0;
        loop {
            let current = *phase.borrow_and_update();
            let deadline = match current {
                Phase::WaitingHello(t) | Phase::WaitingJoin(t) => Some(t),
                Phase::Joined => None,
                Phase::Draining => return Ok(()),
                Phase::Failed => bail!("output unavailable"),
            };
            // Room callbacks may arrive on another task while recv is idle.
            let next = tokio::select! {
                biased;
                changed = phase.changed() => { changed?; continue; }
                _ = async {
                    match deadline {
                        Some(t) => sleep_until(t).await,
                        None => std::future::pending::<()>().await,
                    }
                } => bail!("session deadline"),
                next = input.recv() => next,
            };
            let Some((text, limited)) = next else {
                return Ok(());
            };
            if limited {
                self.peer
                    .send(None, error("RATE_LIMITED", "session", false))?;
            } else {
                let decoded = protocol::decode(&text);
                let (id, result) = match &decoded {
                    Ok(req) => (Some(req.id()), "passed"),
                    Err(fault) => (fault.id, fault.code),
                };
                println!(
                    "event=decode connection_id={} command_id={} result={result}",
                    self.peer.context.connection_id,
                    id.map_or_else(|| "null".into(), |id| id.to_string())
                );
                match decoded {
                    Ok(req) => {
                        errors = 0;
                        self.dispatch(req, matches!(current, Phase::WaitingHello(_)), join_limit)?;
                    }
                    Err(fault) => {
                        errors += 1;
                        self.peer.send(fault.id, decode_error(&fault, errors))?;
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
    rx: &mut (impl tokio::io::AsyncRead + Unpin),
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
    loop {
        // STOP_SENDING must end even a joined session with no pending writes.
        let next = tokio::select! {
            biased;
            err = tx.stopped() => return Err(err.into()),
            item = output.recv() => item,
        };
        let Some((command_id, body)) = next else {
            break;
        };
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
        if let Err(error) = frame::write(&mut tx, &text).await {
            if error.kind() == std::io::ErrorKind::TimedOut {
                println!("session={session} event=write_timeout seq={seq}");
            }
            return Err(error.into());
        }
        // Local stream write, not a client acknowledgement.
        println!("session={session} event=written seq={seq}");
    }
    timeout(LIMIT, tx.finish()).await??;
    println!("session={session} event=fin seq={seq}");
    Ok(())
}

// Construct the guard before polling so even a forbidden uni/datagram racing
// the first application stream produces exactly one disconnect.
pub(crate) fn run(
    conn: Connection,
    instance: Uuid,
    session: u64,
    handler: Arc<dyn Handler>,
    join_limit: Duration,
) -> impl Future<Output = Result<()>> {
    let context = ConnectionContext {
        server_instance_id: instance,
        connection_id: Uuid::new_v4(),
    };
    let (output, recv) = mpsc::channel(frame::OUTPUT);
    let deadline = Instant::now() + LIMIT;
    let (phase, state) = watch::channel(Phase::WaitingHello(deadline));
    let peer = Peer {
        context,
        outbox: Arc::new(Mutex::new(Some(Outbox { output, phase }))),
    };
    let live = Session {
        number: session,
        peer,
        handler,
    };
    async move {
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
            let dispatch = live.process(input, state, join_limit);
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

    #[tokio::test(start_paused = true)]
    async fn full_input_pauses_reader_and_preserves_fifo_and_rate_decisions() {
        let (send, mut input) = mpsc::channel(frame::INPUT);
        let mut bytes = Vec::new();
        for n in 0..=frame::INPUT {
            frame::write(&mut bytes, &n.to_string()).await.unwrap();
        }
        let task = tokio::spawn(async move { read_loop(&mut bytes.as_slice(), send, 1).await });
        tokio::task::yield_now().await;
        assert_eq!(input.len(), 64);
        assert!(!task.is_finished());
        for n in 0..=frame::INPUT {
            assert_eq!(input.recv().await, Some((n.to_string(), n >= 40)));
        }
        task.await.unwrap().unwrap();
        assert!(input.recv().await.is_none());
    }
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
