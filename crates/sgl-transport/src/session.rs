use crate::frame::{self, LIMIT};
use anyhow::{Result, bail, ensure};
use sgl_protocol::{self as protocol, Action, Body, Reply, Request, TeachingEvent, Uuid, WebBody};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until, timeout, timeout_at},
};
use wtransport::{Connection, SendStream};

/// Process-local opt-in. Never read a measurement setting from a client.
#[cfg(feature = "s9-timing")]
pub fn s9_timing_requested() -> bool {
    std::env::var("SGL_S9_TIMING").as_deref() == Ok("1")
}

#[cfg(feature = "s9-timing")]
fn decode_timed(
    text: &str,
    enabled: bool,
) -> (Result<Request, protocol::Fault>, Option<std::time::Instant>) {
    let decoded = protocol::decode(text);
    // Before extracting IDs, logging, checking the session or entering the room queue.
    let at = enabled.then(std::time::Instant::now);
    (decoded, at)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ConnectionContext {
    pub server_instance_id: Uuid,
    pub connection_id: Uuid,
}

/// Synchronous handoff only. Enqueue work without waiting for room or network I/O.
pub trait Handler: Send + Sync + 'static {
    /// Retain this stream-scoped Peer for replies. Legacy handlers fail closed.
    fn handle_chat(&self, peer: &Peer, _stream: u64, _frame: crate::ChatFrame) {
        let _ = peer.send_chat(crate::chat::rejection("UNSUPPORTED"));
    }
    fn chat_written(&self, _ctx: ConnectionContext, _stream: u64, _write: crate::ChatWrite) {}
    fn chat_writable(&self, _ctx: ConnectionContext, _stream: u64) {}
    fn chat_closed(&self, _ctx: ConnectionContext, _stream: u64) {}

    /// Immutable local configuration, never selected by the client's first frame.
    fn experiment(&self) -> Option<(&'static str, Uuid)> {
        None
    }

    /// One validated non-Hello request. Clone the peer to address this connection later.
    fn handle(&self, peer: &Peer, request: Request);
    /// Only validated PlayCard requests on the local game endpoint use this path.
    #[cfg(feature = "s9-timing")]
    fn handle_timed(&self, peer: &Peer, request: Request, _decoded_at: std::time::Instant) {
        self.handle(peer, request);
    }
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

enum Outgoing {
    Game(Option<Uuid>, Body),
    Web(Uuid, WebBody),
}
struct Outbox {
    output: mpsc::Sender<Outgoing>,
    phase: watch::Sender<Phase>,
}

#[derive(Clone)]
pub struct Peer {
    context: ConnectionContext,
    pub(super) chat: Option<crate::chat::Queue>,
    outbox: Arc<Mutex<Option<Outbox>>>,
    pub(super) lan: Option<Arc<crate::lan::Gate>>,
}

impl Peer {
    /// Only an accepted enqueue. No direct socket I/O or game FIFO interaction.
    pub fn send_chat(&self, frame: crate::ChatFrame) -> Result<(), SendError> {
        let slot = self.outbox.lock().unwrap();
        slot.as_ref().ok_or(SendError::Closed)?;
        self.chat.as_ref().ok_or(SendError::Closed)?.send(frame)
    }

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
            Phase::WaitingJoin(until)
                if Instant::now() < until
                    && self
                        .lan
                        .as_ref()
                        .is_none_or(|g| g.can_commit(self.context.connection_id)) =>
            {
                outbox.phase.send_replace(Phase::Joined);
                Ok(())
            }
            Phase::Joined => Ok(()),
            _ => Err(SendError::Closed),
        }
    }

    /// Atomic with respect to fatal replies and close. Success means queued only.
    pub fn send(&self, command_id: Option<Uuid>, body: Body) -> Result<(), SendError> {
        if let Some(gate) = &self.lan {
            match &body {
                Body::JoinRoomResult(result)
                    if matches!(result.status, protocol::Status::Applied) =>
                {
                    if !gate.joined(self.context.connection_id, command_id, result) {
                        // A committed seat without a matching reservation cannot be published.
                        gate.fail();
                        self.close();
                        return Err(SendError::Closed);
                    }
                }
                Body::JoinRoomResult(_) | Body::ProtocolError { .. }
                    if !gate.seated(self.context.connection_id) =>
                {
                    return self.send_and_finish(command_id, body);
                }
                _ => {}
            }
        }
        let fatal = matches!(body, Body::ProtocolError { fatal: true, .. });
        self.enqueue(Outgoing::Game(command_id, body), fatal)
    }

    /// Web controls share the bounded FIFO but do not consume v1 message_seq.
    pub fn send_web(&self, command_id: Uuid, body: WebBody) -> Result<(), SendError> {
        self.enqueue(Outgoing::Web(command_id, body), false)
    }

    /// Queue the final receipt (e.g. after LeaveRoom) and seal all peer handles.
    pub fn send_and_finish(&self, command_id: Option<Uuid>, body: Body) -> Result<(), SendError> {
        self.enqueue(Outgoing::Game(command_id, body), true)
    }

    fn enqueue(&self, item: Outgoing, finish: bool) -> Result<(), SendError> {
        let mut slot = self.outbox.lock().unwrap();
        let outbox = slot.as_ref().ok_or(SendError::Closed)?;
        let result = outbox.output.try_send(item).map_err(|e| match e {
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

// Private S6 observation pipe. Session zero denotes a drain boundary.
pub(super) fn observe(number: u64, stage: &'static str) {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    if *ENABLED.get_or_init(|| std::env::var_os("SGL_SESSION_DIAGNOSTICS").is_some()) {
        println!("session_phase={number} {stage}");
    }
}

pub(super) struct Sessions {
    pub handler: Arc<dyn Handler>,
    pub stopping: watch::Receiver<bool>,
    pub lan: Option<Arc<crate::lan::Gate>>,
}

struct Session {
    number: u64,
    peer: Peer,
    handler: Arc<dyn Handler>,
    #[cfg(feature = "s9-timing")]
    timing: bool,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.peer.close();
        if let Some(gate) = &self.peer.lan {
            gate.disconnect(self.peer.context.connection_id);
        }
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
    let events = fault.id.map(|id| TeachingEvent {
        event_id: Uuid::new_v4(),
        trace_id: id,
        command_id: Some(id),
        source: "server_runtime".into(),
        producer: "server".into(),
        sequence: 0,
        node: "decode".into(),
        outcome: "rejected".into(),
        code: Some(fault.code.into()),
        explanation_key: "decode.rejected".into(),
        evidence_ref: None,
        room_id: None,
        battle_id: None,
    });
    Body::ProtocolError {
        code: fault.code,
        stage: "decode",
        fatal: consecutive >= 3,
        events: events.into_iter().collect(),
    }
}

impl Session {
    fn dispatch(
        &self,
        req: Request,
        waiting_hello: bool,
        join_limit: Duration,
        #[cfg(feature = "s9-timing")] decoded_at: Option<std::time::Instant>,
    ) -> Result<()> {
        let id = req.id();
        let ctx = self.peer.context;
        if let Some(gate) = &self.peer.lan {
            gate.authorize(ctx.connection_id, &req, waiting_hello)?;
        }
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
                #[cfg(feature = "s9-timing")]
                if let Some(at) = decoded_at
                    && matches!(&req, Request::Game(c) if matches!(c.action, Action::PlayCard { .. }))
                {
                    self.handler.handle_timed(&self.peer, req, at);
                    return Ok(());
                }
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
        mut stopping: watch::Receiver<bool>,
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
            if matches!(current, Phase::WaitingJoin(_)) {
                observe(self.number, "waiting_join");
            }
            // Room callbacks may arrive on another task while recv is idle.
            let next = tokio::select! {
                biased;
                changed = phase.changed() => { changed?; continue; }
                // Until shutdown a rejected JoinRoom remains retryable.
                // On stop, finish the FIFO normally without waiting for
                // another client frame or the ten-second join deadline.
                result = stopping.wait_for(|stop| *stop), if matches!(current, Phase::WaitingJoin(_)) => {
                    result?;
                    observe(self.number, "unjoined_stop");
                    return Ok(());
                }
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
                #[cfg(not(feature = "s9-timing"))]
                let decoded = protocol::decode(&text);
                #[cfg(feature = "s9-timing")]
                let (decoded, decoded_at) = decode_timed(&text, self.timing);
                let (id, result) = match &decoded {
                    Ok(req) => (Some(req.id()), "passed"),
                    Err(fault) => (fault.id, fault.code),
                };
                if self.peer.lan.is_none() {
                    println!(
                        "event=decode connection_id={} command_id={} result={result}",
                        self.peer.context.connection_id,
                        id.map_or_else(|| "null".into(), |id| id.to_string())
                    );
                }
                match decoded {
                    Ok(req) => {
                        errors = 0;
                        self.dispatch(
                            req,
                            matches!(current, Phase::WaitingHello(_)),
                            join_limit,
                            #[cfg(feature = "s9-timing")]
                            decoded_at,
                        )?;
                    }
                    Err(fault) => {
                        ensure!(
                            self.peer
                                .lan
                                .as_ref()
                                .is_none_or(|g| g.seated(self.peer.context.connection_id)),
                            "invalid admission"
                        );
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
            Ok(None) => {
                observe(session, "input_eof");
                return Ok(());
            }
            Err(err) if err.kind() == std::io::ErrorKind::ConnectionReset => {
                observe(session, "input_reset");
                return Ok(());
            }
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
) -> Result<bool> {
    let mut seq = 0;
    let mut game_seq = 0;
    let mut room_closed = false;
    loop {
        observe(session, "waiting_output");
        // STOP_SENDING must end even a joined session with no pending writes.
        let next = tokio::select! {
            biased;
            err = tx.stopped() => return Err(err.into()),
            item = output.recv() => item,
        };
        let Some(item) = next else {
            break;
        };
        // seq indexes local write observations, including web controls.
        seq += 1;
        let (command_id, code, fatal, text) = match item {
            Outgoing::Game(id, body) => {
                game_seq += 1;
                let (code, fatal) = match &body {
                    Body::HelloAck { .. } => ("HelloAck", false),
                    Body::ProtocolError { code, fatal, .. } => (*code, *fatal),
                    Body::JoinRoomResult(_) => ("JoinRoomResult", false),
                    Body::CommandResult(_) => ("CommandResult", false),
                    Body::StateUpdate(_) => ("StateUpdate", false),
                    Body::RoomClosed(_) => ("RoomClosed", false),
                    Body::LeaveRoomResult(_) => ("LeaveRoomResult", false),
                };
                let reply = Reply {
                    protocol_version: 1,
                    server_instance_id: instance,
                    message_seq: game_seq,
                    command_id: id,
                    body,
                };
                (id, code, fatal, protocol::encode(&reply))
            }
            Outgoing::Web(id, body) => {
                let name = match &body {
                    WebBody::ControlResult(_) => "ControlResult",
                    WebBody::CertificateResult(_) => "CertificateResult",
                };
                (Some(id), name, false, protocol::encode_web(id, &body))
            }
        };
        let text = text.ok_or_else(|| anyhow::anyhow!("invalid reply"))?;
        room_closed = code == "RoomClosed";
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
    observe(session, "fin_pending");
    timeout(LIMIT, tx.finish()).await??;
    println!("session={session} event=fin seq={seq}");
    Ok(room_closed)
}

// Construct the guard before polling so even a forbidden uni/datagram racing
// the first application stream produces exactly one disconnect.
pub(crate) fn run(
    conn: Connection,
    instance: Uuid,
    session: u64,
    sessions: Arc<Sessions>,
    join_limit: Duration,
    chat: bool,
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
        chat: None,
        lan: sessions.lan.clone(),
        outbox: Arc::new(Mutex::new(Some(Outbox { output, phase }))),
    };
    let live = Session {
        number: session,
        peer,
        handler: sessions.handler.clone(),
        #[cfg(feature = "s9-timing")]
        timing: !chat && sessions.lan.is_none() && s9_timing_requested(),
    };
    async move {
        let (tx, mut rx) = timeout_at(deadline, conn.accept_bi()).await??;
        ensure!(!rx.quic_stream().is_0rtt(), "early stream");
        let admission = if let Some(gate) = &live.peer.lan {
            Some(timeout_at(deadline, gate.redeem(&mut rx, context.connection_id)).await??)
        } else {
            println!(
                "session={session} event=stream early=false connection_id={}",
                context.connection_id
            );
            None
        };
        let revoked = async {
            if let Some(committed) = admission
                && committed.await.is_err()
            {
                bail!("reservation ended");
            }
            std::future::pending::<Result<()>>().await
        };
        let (send, input) = mpsc::channel(frame::INPUT);
        // Retain rx until the writer has acknowledged FIN. Dropping it while
        // draining a fatal reply sends STOP_SENDING too early for Firefox.
        let exchange = async {
            let process = async {
                let dispatch = live.process(input, state, join_limit, sessions.stopping.clone());
                tokio::pin!(dispatch);
                tokio::select! {
                    result = read_loop(&mut rx, send, session) => { result?; dispatch.await? }
                    result = &mut dispatch => result?,
                }
                live.peer.close();
                Ok::<_, anyhow::Error>(())
            };
            let (_, room_closed) =
                tokio::try_join!(process, write_loop(tx, recv, instance, session))?;
            if room_closed {
                // Acknowledging QUIC FIN does not mean Firefox has read it.
                // Keep rx alive until the client closes its writer. Otherwise
                // STOP_SENDING/connection close can race the last reader.read().
                // Never dispatch more commands or extend the server drain limit.
                let _ = timeout(Duration::from_millis(250), rx.read(&mut [0])).await;
            }
            Ok(())
        };
        if chat {
            return tokio::select! {
                result = exchange => result,
                result = revoked => result,
                result = crate::chat::listen(&conn, &live.peer, live.handler.as_ref()) => result,
            };
        }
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

    #[cfg(feature = "s9-timing")]
    #[test]
    fn play_timing_keeps_decode_instant_and_session_checks() {
        use std::time::Instant as Clock;
        #[derive(Default)]
        struct Recorder(Mutex<Vec<Option<Clock>>>);
        impl Handler for Recorder {
            fn handle(&self, _: &Peer, _: Request) {
                self.0.lock().unwrap().push(None);
            }
            fn handle_timed(&self, _: &Peer, _: Request, at: Clock) {
                self.0.lock().unwrap().push(Some(at));
            }
            fn disconnected(&self, _: ConnectionContext) {}
        }
        let examples: serde_json::Value =
            serde_json::from_str(include_str!("../../../protocol/examples.json")).unwrap();
        let play = &examples["examples"][5]["message"];
        let handler = Arc::new(Recorder::default());
        let (output, mut rx) = mpsc::channel(8);
        let (phase, _phase) = watch::channel(Phase::Joined);
        let session = Session {
            number: 1,
            peer: Peer {
                context: ConnectionContext {
                    server_instance_id: Uuid::parse_str(
                        play["server_instance_id"].as_str().unwrap(),
                    )
                    .unwrap(),
                    connection_id: Uuid::new_v4(),
                },
                chat: None,
                lan: None,
                outbox: Arc::new(Mutex::new(Some(Outbox { output, phase }))),
            },
            handler: handler.clone(),
            timing: true,
        };
        let dispatch = |msg: &serde_json::Value, enabled, hello| {
            let (request, at) = decode_timed(&msg.to_string(), enabled);
            std::thread::sleep(Duration::from_millis(3));
            session
                .dispatch(request.unwrap(), hello, LIMIT, at)
                .unwrap();
            at
        };
        let first = dispatch(play, true, false);
        assert!(first.unwrap().elapsed() >= Duration::from_millis(3));
        assert_eq!(dispatch(play, false, false), None);
        dispatch(&examples["examples"][13]["message"], true, false);
        let mut wrong = play.clone();
        wrong["server_instance_id"] = Uuid::new_v4().to_string().into();
        dispatch(&wrong, true, false);
        assert!(matches!(
            rx.try_recv(),
            Ok(Outgoing::Game(
                _,
                Body::ProtocolError {
                    code: "INSTANCE_MISMATCH",
                    ..
                }
            ))
        ));
        dispatch(play, true, true);
        assert!(matches!(
            rx.try_recv(),
            Ok(Outgoing::Game(
                _,
                Body::ProtocolError {
                    code: "HELLO_REQUIRED",
                    ..
                }
            ))
        ));
        assert!(decode_timed("{}", true).0.is_err());
        assert_eq!(*handler.0.lock().unwrap(), vec![first, None, None]);
    }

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
