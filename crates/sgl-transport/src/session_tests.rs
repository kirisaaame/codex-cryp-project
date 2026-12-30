//! Real loopback QUIC, ephemeral identity and ports. No local CA installation.
use super::*;
use rustls::RootCertStore;
use serde_json::{Value, json};
use sgl_protocol::{Action, Body, ControlResult, LeaveRoomResult, Request, Status, Uuid, WebBody};
use std::pin::Pin;
use tokio::{
    sync::{mpsc, oneshot},
    time::timeout,
};
use wtransport::{
    ClientConfig, Endpoint, Identity,
    config::{DnsLookupFuture, DnsResolver},
    endpoint::ConnectOptions,
};

#[derive(Debug)]
struct Local(u16);
impl DnsResolver for Local {
    fn resolve(&self, host: &str) -> Pin<Box<dyn DnsLookupFuture>> {
        assert_eq!(host, format!("localhost:{}", self.0));
        let port = self.0;
        Box::pin(async move { Ok(Some(([127, 0, 0, 1], port).into())) })
    }
}

enum Event {
    Request(Peer, Uuid),
    Closed(ConnectionContext),
}

enum ChatEvent {
    Input(Peer, u64, String),
    Written(u64, ChatWrite),
    Writable(u64),
    Closed(u64),
}
struct Mock(
    mpsc::UnboundedSender<Event>,
    mpsc::UnboundedSender<ChatEvent>,
);
impl Handler for Mock {
    fn handle_chat(&self, peer: &Peer, id: u64, frame: ChatFrame) {
        let kind = frame.value()["kind"].as_str().unwrap();
        self.1
            .send(ChatEvent::Input(peer.clone(), id, kind.into()))
            .unwrap();
    }
    fn chat_written(&self, _: ConnectionContext, id: u64, item: ChatWrite) {
        let _ = self.1.send(ChatEvent::Written(id, item));
    }
    fn chat_writable(&self, _: ConnectionContext, id: u64) {
        let _ = self.1.send(ChatEvent::Writable(id));
    }
    fn chat_closed(&self, _: ConnectionContext, id: u64) {
        let _ = self.1.send(ChatEvent::Closed(id));
    }
    fn handle(&self, peer: &Peer, request: Request) {
        let id = request.id();
        self.0.send(Event::Request(peer.clone(), id)).unwrap();
        match request {
            Request::Game(c)
                if matches!(
                    c.action,
                    Action::JoinRoom {
                        target_room_id: Some(_),
                        ..
                    }
                ) =>
            {
                // The mock actor completes admission asynchronously via Lab::admit.
            }
            Request::Game(c) if matches!(c.action, Action::LeaveRoom {}) => {
                peer.send_and_finish(
                    Some(id),
                    Body::LeaveRoomResult(LeaveRoomResult {
                        status: Status::Applied,
                        code: None,
                    }),
                )
                .unwrap();
            }
            _ => peer.send(Some(id), busy()).unwrap(),
        }
    }
    fn disconnected(&self, ctx: ConnectionContext) {
        println!("mock disconnected connection={}", ctx.connection_id);
        let _ = self.0.send(Event::Closed(ctx));
    }
}

fn busy() -> Body {
    Body::ProtocolError {
        code: "SERVER_BUSY",
        stage: "session",
        fatal: false,
        events: vec![],
    }
}

fn example(index: usize, id: Uuid) -> Value {
    let mut doc: Value =
        serde_json::from_str(include_str!("../../../protocol/examples.json")).unwrap();
    let mut cmd = doc["examples"][index]["message"].take();
    cmd["command_id"] = json!(id);
    cmd
}

async fn receive(rx: &mut wtransport::RecvStream, seq: u64, id: Uuid, code: &str) -> Value {
    let text = frame::read(rx).await.unwrap().expect("reply before FIN");
    assert!(sgl_protocol::valid_reply(&text));
    let m: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(m["message_seq"], seq);
    assert_eq!(m["command_id"], json!(id));
    assert_eq!(
        m["payload"]["code"].as_str().or(m["type"].as_str()),
        Some(code)
    );
    m
}

struct Streams {
    connection: wtransport::Connection,
    tx: wtransport::SendStream,
    rx: wtransport::RecvStream,
    ctx: ConnectionContext,
}
struct Lab {
    port: u16,
    client: Endpoint<wtransport::endpoint::endpoint_side::Client>,
    seen: mpsc::UnboundedReceiver<Event>,
    chat: mpsc::UnboundedReceiver<ChatEvent>,
    stop: oneshot::Sender<()>,
    task: tokio::task::JoinHandle<Result<()>>,
}

impl Lab {
    fn start(port: u16) -> Result<Self> {
        Self::start_on(port, &tokio::runtime::Handle::current())
    }

    fn start_on(port: u16, server_runtime: &tokio::runtime::Handle) -> Result<Self> {
        let identity = Identity::self_signed(["localhost"])?;
        let cert = CertificateDer::from(identity.certificate_chain().as_slice()[0].der().to_vec());
        let mut roots = RootCertStore::empty();
        roots.add(cert.clone())?;
        let server_scope = server_runtime.enter();
        let server = Server::bind_with(port, |addr| {
            config_with_key(
                addr,
                Duration::from_secs(30),
                cert.clone(),
                PrivateKeyDer::try_from(identity.private_key().secret_der().to_vec()).unwrap(),
                false,
            )
        })?;
        let port = server.port();
        let (events, seen) = mpsc::unbounded_channel();
        let (stop, stopped) = oneshot::channel();
        let (notices, chat) = mpsc::unbounded_channel();
        let task = tokio::spawn(server.serve(Mock(events, notices), async {
            stopped.await?;
            Ok(())
        }));
        drop(server_scope);
        let mut transport = quinn::TransportConfig::default();
        // Bound the receive window so a client not reading will block a real write.
        transport.stream_receive_window(4096u32.into());
        let tls = wtransport::tls::client::build_default_tls_config(Arc::new(roots), None);
        let client = Endpoint::client(
            ClientConfig::builder()
                .with_bind_address(([127, 0, 0, 1], 0).into())
                .with_custom_tls_and_transport(tls, transport)
                .dns_resolver(Local(port))
                .build(),
        )?;

        Ok(Self {
            port,
            client,
            seen,
            chat,
            stop,
            task,
        })
    }

    async fn connect(&self) -> Result<Streams> {
        self.connect_path(PATH).await
    }
    async fn connect_path(&self, path: &str) -> Result<Streams> {
        let port = self.port;
        let url = format!("https://localhost:{port}{path}");
        let c = self
            .client
            .connect(
                ConnectOptions::builder(&url)
                    .add_header("origin", ORIGIN)
                    .build(),
            )
            .await?;
        let (mut tx, mut rx) = c.open_bi().await?.await?;
        let id = Uuid::new_v4();
        frame::write(&mut tx, &example(0, id).to_string()).await?;
        let ack = receive(&mut rx, 1, id, "HelloAck").await;
        let ctx = ConnectionContext {
            server_instance_id: serde_json::from_value(ack["server_instance_id"].clone())?,
            connection_id: serde_json::from_value(ack["payload"]["connection_id"].clone())?,
        };

        Ok(Streams {
            connection: c,
            tx,
            rx,
            ctx,
        })
    }

    async fn admit(&mut self, streams: &mut Streams) -> Result<Peer> {
        let peer = self.submit(streams, example(2, Uuid::new_v4())).await?;
        // Confirm the binding without fabricating a JoinRoomResult.
        peer.mark_joined()?;
        Ok(peer)
    }

    async fn request(&mut self, streams: &mut Streams, seq: u64) -> Result<Peer> {
        let id = Uuid::new_v4();
        let peer = self.submit(streams, example(1, id)).await?;
        receive(&mut streams.rx, seq, id, "SERVER_BUSY").await;
        Ok(peer)
    }

    async fn submit(&mut self, streams: &mut Streams, mut command: Value) -> Result<Peer> {
        let id: Uuid = serde_json::from_value(command["command_id"].clone())?;
        command["server_instance_id"] = json!(streams.ctx.server_instance_id);
        frame::write(&mut streams.tx, &command.to_string()).await?;
        let Some(Event::Request(peer, got)) = self.seen.recv().await else {
            panic!("expected request")
        };
        assert_eq!((peer.context(), got), (streams.ctx, id));
        Ok(peer)
    }

    async fn closed(&mut self, ctx: ConnectionContext) {
        assert!(matches!(self.seen.recv().await, Some(Event::Closed(c)) if c == ctx));
    }

    async fn shutdown(mut self) -> Result<()> {
        self.stop.send(()).unwrap();
        self.task.await??;
        assert!(
            self.seen.recv().await.is_none(),
            "unexpected extra callback"
        );
        Ok(())
    }
}

#[tokio::test]
async fn chat_at_allowed_rate_fills_real_window_and_drains_without_commands() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut lab = Lab::start(0)?;
        let mut game = lab.connect_path(CHAT_PATH).await?;
        lab.admit(&mut game).await?;
        let (mut tx, mut rx) = game.connection.open_bi().await?.await?;
        frame::write(&mut tx, r#"{"v":1,"kind":"open","purpose":"tactics"}"#).await?;
        let Some(ChatEvent::Input(peer, 1, _)) = lab.chat.recv().await else {
            panic!()
        };
        let q = peer.chat.as_ref().unwrap();
        let send = |seq| {
            peer.send_chat(ChatFrame::outbound(json!({
            "v":1,"generation":7,"direction":"r2i","kind":"record","seq":seq,"data":"A".repeat(3000)
        })).unwrap())
        };
        // Confirm uses its own allowance. It consumes most of the 4096-byte
        // receive window before the first user record can finish.
        send(1)?;
        assert!(matches!(
            lab.chat.recv().await,
            Some(ChatEvent::Written(1, ChatWrite::Record { seq: 1, .. }))
        ));
        assert!(matches!(
            lab.chat.recv().await,
            Some(ChatEvent::Writable(1))
        ));
        for seq in 2..=17 {
            send(seq)?;
            tokio::time::sleep(Duration::from_millis(205)).await;
        }
        assert_eq!(send(18), Err(SendError::Full));
        lab.request(&mut game, 2).await?;
        assert_eq!(q.sample(), (16, 16, 1, 1));
        // The only activity from here until all callbacks arrive is reading.
        for seq in 1..=17 {
            let text = frame::read(&mut rx).await?.unwrap();
            let f =
                sgl_protocol::decode_chat_body(text.as_bytes(), sgl_protocol::ChatSource::Server)?;
            assert_eq!(f.value()["seq"], seq);
            if seq > 1 {
                let receipt = ChatWrite::Record {
                    generation: 7,
                    direction: "r2i",
                    seq,
                };
                assert!(
                    matches!(lab.chat.recv().await, Some(ChatEvent::Written(1, w)) if w == receipt)
                );
                assert!(matches!(
                    lab.chat.recv().await,
                    Some(ChatEvent::Writable(1))
                ));
            }
        }
        assert_eq!(q.sample(), (0, 16, 1, 17));
        drop(tx);
        assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Closed(1))));
        game.tx.finish().await?;
        lab.closed(game.ctx).await;
        lab.shutdown().await
    })
    .await?
}

#[tokio::test]
async fn chat_backpressure_and_stream_replacement() -> Result<()> {
    timeout(Duration::from_secs(15), async {
        let mut lab = Lab::start(0)?;
        let mut s = lab.connect_path(CHAT_PATH).await?;
        let game = lab.admit(&mut s).await?;
        let open = r#"{"v":1,"kind":"open","purpose":"tactics"}"#;
        let record = |seq: u32| ChatFrame::outbound(json!({
            "v":1,"generation":4,"direction":"i2r","kind":"record","seq":seq,"data":"A".repeat(3000)
        })).unwrap();
        assert_eq!(game.send_chat(record(1)), Err(SendError::Closed));
        let (mut tx, mut rx) = s.connection.open_bi().await?.await?;
        frame::write(&mut tx, open).await?;
        let Some(ChatEvent::Input(peer, 1, kind)) = lab.chat.recv().await else { panic!() };
        assert_eq!(kind, "open");
        let (mut extra, mut rejected) = s.connection.open_bi().await?.await?;
        frame::write(&mut extra, open).await?;
        let reject: Value = serde_json::from_str(&frame::read(&mut rejected).await?.unwrap())?;
        assert_eq!(reject["reason"], "ALREADY_OPEN");

        // Single-threaded runtime: fill all slots before yielding. The client
        // advertises 4096 bytes per stream, so write two must stall.
        for seq in 1..=16 { peer.send_chat(record(seq))?; }
        assert_eq!(peer.send_chat(record(17)), Err(SendError::Full));
        lab.request(&mut s, 2).await?;
        let receipt = |seq| ChatWrite::Record { generation:4, direction:"i2r", seq };
        assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Written(1, w)) if w == receipt(1)));
        assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Writable(1))));
        assert!(timeout(Duration::from_millis(80), lab.chat.recv()).await.is_err());
        // No more game commands or chat input to drive the writer.
        for seq in 1..=16 {
            let received: Value = serde_json::from_str(&frame::read(&mut rx).await?.unwrap())?;
            assert_eq!(received["seq"], seq);
            if seq > 1 {
                assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Written(1, w)) if w == receipt(seq)));
                assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Writable(1))));
            }
        }
        frame::write(&mut tx, r#"{"v":1,"kind":"cancel"}"#).await?;
        assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Input(_,1,k)) if k == "cancel"));
        assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Closed(1))));
        let (mut next, _read) = s.connection.open_bi().await?.await?;
        frame::write(&mut next, open).await?;
        assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Input(_,2,_))));
        assert_eq!(peer.send_chat(record(1)), Err(SendError::Closed));
        // A stale close is a room decision and cannot stop the new reader.
        frame::write(&mut next, r#"{"v":1,"kind":"close","generation":1,"reason":"ENDED"}"#).await?;
        frame::write(&mut next, r#"{"v":1,"kind":"handshake","generation":2,"direction":"i2r","step":1,"data":"AQ=="}"#).await?;
        for kind in ["close", "handshake"] {
            assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Input(_,2,k)) if k == kind));
        }
        // An overlong declaration is rejected before waiting for the body.
        next.write_all(&4097u32.to_be_bytes()).await?;
        assert!(matches!(lab.chat.recv().await, Some(ChatEvent::Closed(2))));
        lab.request(&mut s, 3).await?;
        s.tx.finish().await?;
        lab.closed(s.ctx).await;
        lab.shutdown().await
    }).await?
}

#[tokio::test]
async fn only_identified_decode_failures_return_a_teaching_event() -> Result<()> {
    let mut lab = Lab::start(0)?;
    let mut s = lab.connect().await?;
    let id = Uuid::new_v4();
    frame::write(&mut s.tx, &example(8, id).to_string()).await?;
    let reply = receive(&mut s.rx, 2, id, "UNKNOWN_FIELD").await;
    let events = reply["payload"]["events"].as_array().unwrap();
    assert_eq!(events.len(), 1);
    let event = &events[0];
    assert_eq!(event["trace_id"], json!(id));
    assert_eq!(event["command_id"], json!(id));
    assert_eq!(event["source"], "server_runtime");
    assert_eq!(event["explanation_key"], "decode.rejected");
    assert_eq!(event["code"], "UNKNOWN_FIELD");
    assert!(event["room_id"].is_null() && event["battle_id"].is_null());
    frame::write(&mut s.tx, "{").await?;
    let text = frame::read(&mut s.rx).await?.unwrap();
    assert!(sgl_protocol::valid_reply(&text));
    let anonymous: Value = serde_json::from_str(&text)?;
    assert!(anonymous["command_id"].is_null());
    assert_eq!(anonymous["payload"]["events"], json!([]));
    lab.request(&mut s, 4).await?;
    s.tx.finish().await?;
    lab.closed(s.ctx).await;
    lab.shutdown().await
}

#[tokio::test]
async fn two_sessions_order_targeting_fatal_fin_and_single_stream() -> Result<()> {
    timeout(Duration::from_secs(10), async {
        let mut lab = Lab::start(0)?;
        let (first, second) = tokio::try_join!(lab.connect(), lab.connect())?;
        let Streams { connection: a, tx: mut at, rx: mut ar, ctx: ac } = first;
        let Streams { connection: b, tx: mut bt, rx: mut br, ctx: bc } = second;
        assert_ne!(ac.connection_id, bc.connection_id);
        assert_eq!(ac.server_instance_id, bc.server_instance_id);
        let join = |id| {
            let mut m = example(1, id);
            m["server_instance_id"] = json!(ac.server_instance_id);
            m.to_string()
        };
        let stale = Uuid::new_v4();
        frame::write(&mut at, &example(1, stale).to_string()).await?;
        receive(&mut ar, 2, stale, "INSTANCE_MISMATCH").await;
        let id = Uuid::new_v4();
        frame::write(&mut at, &join(id)).await?;
        receive(&mut ar, 3, id, "SERVER_BUSY").await;
        let Some(Event::Request(pa, got)) = lab.seen.recv().await else {
            panic!()
        };
        assert_eq!((pa.context(), got), (ac, id));
        // Same command ID on another connection is still a separate delivery.
        frame::write(&mut bt, &join(id)).await?;
        receive(&mut br, 2, id, "SERVER_BUSY").await;
        let Some(Event::Request(pb, got)) = lab.seen.recv().await else {
            panic!()
        };
        assert_eq!((pb.context(), got), (bc, id));
        let targeted = Uuid::new_v4();
        pb.send(Some(targeted), busy())?;
        receive(&mut br, 3, targeted, "SERVER_BUSY").await;

        let bad = Uuid::new_v4();
        let mut wrong = example(0, bad);
        wrong["protocol_version"] = json!(2);
        frame::write(&mut at, &wrong.to_string()).await?;
        let fatal = receive(&mut ar, 4, bad, "UNSUPPORTED_VERSION").await;
        assert_eq!(fatal["payload"]["fatal"], true);
        assert!(frame::read(&mut ar).await?.is_none());
        a.closed().await;
        assert!(matches!(lab.seen.recv().await, Some(Event::Closed(c)) if c == ac));
        assert_eq!(pa.send(Some(id), busy()), Err(SendError::Closed));

        let last = Uuid::new_v4();
        frame::write(&mut bt, &join(last)).await?;
        bt.finish().await?;
        receive(&mut br, 4, last, "SERVER_BUSY").await;
        assert!(frame::read(&mut br).await?.is_none());
        b.closed().await;
        assert!(
            matches!(lab.seen.recv().await, Some(Event::Request(p, i)) if p.context() == bc && i == last)
        );
        assert!(matches!(lab.seen.recv().await, Some(Event::Closed(c)) if c == bc));

        let Streams { connection: extra, tx: _tx, rx: _rx, ctx } = lab.connect().await?;
        let (mut illegal, _read) = extra.open_bi().await?.await?;
        let _ = frame::write(&mut illegal, &join(id)).await;
        extra.closed().await;
        assert!(matches!(lab.seen.recv().await, Some(Event::Closed(c)) if c == ctx));

        // A retained room handle can finish an otherwise idle session. Its
        // clones cannot keep the writer alive or enqueue past the fatal reply.
        let Streams { connection: idle, mut tx, mut rx, ctx } = lab.connect().await?;
        frame::write(&mut tx, &join(id)).await?;
        receive(&mut rx, 2, id, "SERVER_BUSY").await;
        let Some(Event::Request(peer, _)) = lab.seen.recv().await else {
            panic!("missing handoff")
        };
        let fatal = Body::ProtocolError {
            code: "SERVER_BUSY",
            stage: "session",
            fatal: true,
            events: vec![],
        };
        peer.clone().send(Some(id), fatal)?;
        assert_eq!(peer.send(Some(id), busy()), Err(SendError::Closed));
        let last = receive(&mut rx, 3, id, "SERVER_BUSY").await;
        assert_eq!(last["payload"]["fatal"], true);
        assert!(frame::read(&mut rx).await?.is_none());
        idle.closed().await;
        assert!(matches!(lab.seen.recv().await, Some(Event::Closed(c)) if c == ctx));
        lab.shutdown().await
    })
    .await?
}

#[tokio::test]
async fn refresh_reconnect_stop_and_rebind() -> Result<()> {
    timeout(Duration::from_secs(10), async {
        let mut lab = Lab::start(0)?;
        let port = lab.port;
        let mut old = lab.connect().await?;
        let stale = lab.admit(&mut old).await?;
        old.connection.close(0u32.into(), b"refresh");
        let mut new = lab.connect().await?;
        lab.closed(old.ctx).await;
        assert_eq!(stale.mark_joined(), Err(SendError::Closed));
        assert_eq!(stale.send_and_finish(None, busy()), Err(SendError::Closed));
        let peer = lab.admit(&mut new).await?;
        assert_ne!(new.ctx, old.ctx);
        lab.stop.send(()).unwrap();
        lab.task.await??;
        new.connection.closed().await;
        assert!(matches!(lab.seen.recv().await, Some(Event::Closed(c)) if c == new.ctx));
        assert!(lab.seen.recv().await.is_none());
        assert_eq!(peer.send(None, busy()), Err(SendError::Closed));
        let mut restarted = Lab::start(port)?;
        let next = restarted.connect().await?;
        assert_ne!(next.ctx.server_instance_id, new.ctx.server_instance_id);
        next.connection.close(0u32.into(), b"done");
        restarted.closed(next.ctx).await;
        restarted.shutdown().await
    })
    .await?
}

#[tokio::test]
async fn room_closed_keeps_reader_until_peer_fin_but_bounds_silent_peer() -> Result<()> {
    let mut examples: Value =
        serde_json::from_str(include_str!("../../../protocol/server-examples.json"))?;
    let payload = &mut examples["examples"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|e| e["name"] == "room_closed")
        .unwrap()["message"]["payload"];
    payload["reason"] = json!("server_shutdown");
    let mut lab = Lab::start(0)?;
    for reply in [true, false] {
        let mut client = lab.connect().await?;
        let peer = lab.admit(&mut client).await?;
        peer.send_and_finish(
            None,
            Body::RoomClosed(serde_json::from_value(payload.clone())?),
        )?;
        let last = frame::read(&mut client.rx).await?.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&last)?["type"], "RoomClosed");
        assert!(frame::read(&mut client.rx).await?.is_none());
        // The transport ACK alone must not tear down Firefox's writer.
        assert!(
            timeout(Duration::from_millis(40), lab.seen.recv())
                .await
                .is_err()
        );
        if reply {
            client.tx.finish().await?;
        }
        timeout(Duration::from_secs(1), lab.closed(client.ctx)).await?;
    }
    lab.shutdown().await
}

#[tokio::test]
async fn leave_drains_one_last_reply_and_fin() -> Result<()> {
    timeout(Duration::from_secs(4), async {
        let mut lab = Lab::start(0)?;
        let mut streams = lab.connect().await?;
        let peer = lab.admit(&mut streams).await?;
        let id = Uuid::new_v4();
        // A Web reply and the final v1 reply share the FIFO. HelloAck was v1 #1.
        let control_id = Uuid::new_v4();
        peer.send_web(
            control_id,
            WebBody::ControlResult(ControlResult {
                status: Status::Rejected,
                code: Some("SERVER_BUSY".into()),
                bot_player_id: None,
            }),
        )
        .unwrap();
        let mut leave = example(14, id);
        leave["server_instance_id"] = json!(streams.ctx.server_instance_id);
        frame::write(&mut streams.tx, &leave.to_string()).await?;
        let web = frame::read(&mut streams.rx)
            .await?
            .expect("control before FIN");
        assert!(sgl_protocol::valid_reply(&web));
        let control: Value = serde_json::from_str(&web)?;
        assert_eq!(control["command_id"], json!(control_id));
        assert_eq!(control["type"], "ControlResult");
        assert!(control.get("message_seq").is_none());
        let reply = receive(&mut streams.rx, 2, id, "LeaveRoomResult").await;
        assert_eq!(reply["payload"]["status"], "applied");
        assert!(frame::read(&mut streams.rx).await?.is_none());
        assert!(matches!(
            lab.seen.recv().await,
            Some(Event::Request(p, i)) if p.context() == streams.ctx && i == id
        ));
        lab.closed(streams.ctx).await;
        assert_eq!(peer.send(None, busy()), Err(SendError::Closed));
        lab.shutdown().await
    })
    .await?
}

#[tokio::test]
async fn full_output_and_stopped_reader_disconnect_once() -> Result<()> {
    timeout(Duration::from_secs(4), async {
        let mut lab = Lab::start(0)?;
        let mut full = lab.connect().await?;
        let peer = lab.admit(&mut full).await?;
        // Current-thread runtime: no writer poll between these enqueues.
        assert_eq!(frame::OUTPUT, 128);
        for _ in 0..frame::OUTPUT {
            peer.send(None, busy())?;
        }
        assert_eq!(peer.send(None, busy()), Err(SendError::Full));
        assert_eq!(peer.send(None, busy()), Err(SendError::Closed));
        lab.closed(full.ctx).await;
        full.connection.closed().await;
        let mut stopped = lab.connect().await?;
        let peer = lab.admit(&mut stopped).await?;
        stopped.rx.stop(1u32.into());
        lab.closed(stopped.ctx).await;
        assert_eq!(peer.send(None, busy()), Err(SendError::Closed));
        lab.shutdown().await
    })
    .await?
}

#[tokio::test]
async fn blocked_network_write_times_out() -> Result<()> {
    timeout(Duration::from_secs(9), async {
        let mut lab = Lab::start(0)?;
        let mut streams = lab.connect().await?;
        let peer = lab.admit(&mut streams).await?;
        let start = tokio::time::Instant::now();
        for _ in 0..64 {
            peer.send(None, busy())?;
        }
        lab.closed(streams.ctx).await;
        println!("blocked_write_ms={}", start.elapsed().as_millis());
        assert!(start.elapsed() >= frame::LIMIT);
        assert_eq!(peer.send(None, busy()), Err(SendError::Closed));
        lab.shutdown().await
    })
    .await?
}

#[tokio::test]
async fn no_hello_times_out_without_input() -> Result<()> {
    timeout(Duration::from_secs(8), async {
        let mut lab = Lab::start(0)?;
        let url = format!("https://localhost:{}/game", lab.port);
        let start = tokio::time::Instant::now();
        let c = lab
            .client
            .connect(
                ConnectOptions::builder(&url)
                    .add_header("origin", ORIGIN)
                    .build(),
            )
            .await?;
        let (_tx, _rx) = c.open_bi().await?.await?;
        c.closed().await;
        println!("missing_hello_ms={}", start.elapsed().as_millis());
        assert!(start.elapsed() >= frame::LIMIT);
        assert!(matches!(lab.seen.recv().await, Some(Event::Closed(_))));
        lab.shutdown().await
    })
    .await?
}

#[tokio::test]
async fn rejected_join_is_retryable_until_stop_then_gets_fin_without_client_eof() -> Result<()> {
    timeout(Duration::from_secs(5), async {
        let mut lab = Lab::start(0)?;
        let mut stale = lab.connect().await?;
        for seq in 2..=3 {
            let id = Uuid::new_v4();
            let peer = lab.submit(&mut stale, example(2, id)).await?;
            peer.send(
                Some(id),
                Body::JoinRoomResult(sgl_protocol::JoinRoomResult {
                    status: Status::Rejected,
                    code: Some("ROOM_NOT_FOUND".into()),
                    player_id: None,
                    snapshot: None,
                }),
            )?;
            receive(&mut stale.rx, seq, id, "ROOM_NOT_FOUND").await;
        }
        // The rejected peer deliberately keeps its send side open. An
        // independent joined peer must still receive its own last reply.
        let mut other = lab.connect().await?;
        let joined = lab.admit(&mut other).await?;
        let id = Uuid::new_v4();
        joined.send_and_finish(Some(id), busy())?;
        lab.stop.send(()).unwrap();
        receive(&mut other.rx, 2, id, "SERVER_BUSY").await;
        assert!(frame::read(&mut other.rx).await?.is_none());
        assert!(frame::read(&mut stale.rx).await?.is_none());
        lab.task.await??;
        let mut expected = vec![stale.ctx, other.ctx];
        while let Some(event) = lab.seen.recv().await {
            let Event::Closed(ctx) = event else {
                panic!("extra request")
            };
            let index = expected
                .iter()
                .position(|x| *x == ctx)
                .expect("unexpected disconnect");
            expected.swap_remove(index);
        }
        assert!(expected.is_empty());
        Lab::start(lab.port)?.shutdown().await
    })
    .await?
}

#[tokio::test]
async fn rejected_join_does_not_extend_ten_second_deadline() -> Result<()> {
    timeout(Duration::from_secs(13), async {
        let mut lab = Lab::start(0)?;
        let start = tokio::time::Instant::now();
        let mut streams = lab.connect().await?;
        tokio::time::sleep(Duration::from_secs(5)).await;
        let peer = lab.request(&mut streams, 2).await?;
        lab.closed(streams.ctx).await;
        println!("unjoined_ms={}", start.elapsed().as_millis());
        assert!(start.elapsed() >= Duration::from_secs(10));
        assert_eq!(peer.mark_joined(), Err(SendError::Closed));
        lab.shutdown().await
    })
    .await?
}

#[tokio::test]
#[ignore = "31 second real-time QUIC keepalive check"]
async fn joined_waits_over_thirty_seconds_then_exchanges_frames() -> Result<()> {
    timeout(Duration::from_secs(40), async {
        let mut lab = Lab::start(0)?;
        let mut streams = lab.connect().await?;
        let peer = lab.admit(&mut streams).await?;
        let start = tokio::time::Instant::now();
        tokio::time::sleep(Duration::from_secs(31)).await;
        assert_eq!(
            lab.request(&mut streams, 2).await?.context(),
            peer.context()
        );
        println!(
            "joined connection={} waited_ms={}",
            streams.ctx.connection_id,
            start.elapsed().as_millis()
        );
        streams.tx.finish().await?;
        assert!(frame::read(&mut streams.rx).await?.is_none());
        lab.closed(streams.ctx).await;
        lab.shutdown().await
    })
    .await?
}

#[test]
#[ignore = "real-time QUIC idle timeout with a silent client"]
fn silent_peer_expires_despite_server_keepalive() -> Result<()> {
    use tokio::runtime::Builder;
    let server = Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    let client = Builder::new_current_thread().enable_all().build()?;
    let (mut lab, streams, peer) = client.block_on(async {
        let mut lab = Lab::start_on(0, server.handle())?;
        let mut streams = lab.connect().await?;
        let peer = lab.admit(&mut streams).await?;
        Ok::<_, anyhow::Error>((lab, streams, peer))
    })?;
    // Keep the client socket and streams alive but stop driving their runtime.
    // No CONNECTION_CLOSE, FIN or acknowledgement reaches the running server.
    server.block_on(async {
        let start = tokio::time::Instant::now();
        timeout(Duration::from_secs(42), lab.closed(streams.ctx)).await?;
        println!("silent_peer_ms={}", start.elapsed().as_millis());
        assert!(start.elapsed() >= Duration::from_secs(29));
        assert_eq!(peer.send(None, busy()), Err(SendError::Closed));
        lab.shutdown().await
    })
}

#[tokio::test]
async fn shutdown_drains_healthy_writer_alongside_stalled_sessions() -> Result<()> {
    timeout(Duration::from_secs(6), async {
        let mut lab = Lab::start(0)?;
        let mut healthy = lab.connect().await?;
        let peer = lab.admit(&mut healthy).await?;
        let mut hello = lab.connect().await?;
        let mut stalled = Vec::new();
        for _ in 0..2 {
            let mut stream = lab.connect().await?;
            let slow = lab.admit(&mut stream).await?;
            // Exceed the 4096-byte QUIC receive window without filling the FIFO.
            for _ in 0..64 {
                slow.send(None, busy())?;
            }
            slow.send_and_finish(None, busy())?;
            stalled.push(stream);
        }
        let id = Uuid::new_v4();
        peer.send_and_finish(Some(id), busy())?;
        let start = tokio::time::Instant::now();
        let stop = std::mem::replace(&mut lab.stop, oneshot::channel().0);
        stop.send(()).unwrap();
        receive(&mut healthy.rx, 2, id, "SERVER_BUSY").await;
        assert!(frame::read(&mut healthy.rx).await?.is_none());
        // Both responsive streams finish before the stalled writers. Their
        // independent QUIC acknowledgements can arrive in either order.
        assert!(frame::read(&mut hello.rx).await?.is_none());
        let mut responsive = vec![healthy.ctx, hello.ctx];
        while !responsive.is_empty() {
            let Some(Event::Closed(ctx)) = lab.seen.recv().await else {
                panic!("missing responsive disconnect")
            };
            let i = responsive
                .iter()
                .position(|c| *c == ctx)
                .expect("unexpected early disconnect");
            responsive.swap_remove(i);
        }
        assert!(start.elapsed() < Duration::from_secs(1));
        // No new handshake may reach the application during the drain.
        assert!(
            timeout(Duration::from_millis(150), lab.connect())
                .await
                .is_err()
        );
        let mut pending = vec![stalled[0].ctx, stalled[1].ctx];
        while !pending.is_empty() {
            let Some(Event::Closed(ctx)) = lab.seen.recv().await else {
                panic!("missing disconnect")
            };
            let i = pending
                .iter()
                .position(|expected| *expected == ctx)
                .expect("unexpected disconnect");
            pending.swap_remove(i);
        }
        assert!(start.elapsed() >= Duration::from_secs(1));
        assert!(start.elapsed() < Duration::from_millis(1800));
        lab.task.await??;
        assert!(lab.seen.recv().await.is_none());
        Lab::start(lab.port)?.shutdown().await
    })
    .await?
}

#[tokio::test]
async fn failed_stop_still_finishes_pending_output_and_releases_port() -> Result<()> {
    timeout(Duration::from_secs(5), async {
        let mut lab = Lab::start(0)?;
        let mut client = lab.connect().await?;
        let peer = lab.admit(&mut client).await?;
        let id = Uuid::new_v4();
        peer.send_and_finish(Some(id), busy())?;
        drop(lab.stop); // oneshot receiver returns the original stop error
        receive(&mut client.rx, 2, id, "SERVER_BUSY").await;
        assert!(frame::read(&mut client.rx).await?.is_none());
        let error = lab.task.await?.unwrap_err();
        assert!(error.is::<oneshot::error::RecvError>());
        assert!(matches!(lab.seen.recv().await, Some(Event::Closed(c)) if c == client.ctx));
        assert!(lab.seen.recv().await.is_none());
        assert_eq!(peer.send(None, busy()), Err(SendError::Closed));
        Lab::start(lab.port)?.shutdown().await
    })
    .await?
}

#[test]
fn stop_between_loopback_steps_releases_partial_endpoints() -> Result<()> {
    let identity = Identity::self_signed(["localhost"])?;
    for target in ["v4_bound", "v6_bind_start", "v6_bound"] {
        let mut port = None;
        let mut stages = Vec::new();
        // The isolated process drops its current-thread runtime on exit.
        // Include the QUIC driver tasks in the release check.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let result = runtime.block_on(async {
            Server::bind_endpoints(
                0,
                |addr| {
                    config_with_key(
                        addr,
                        Duration::from_secs(30),
                        CertificateDer::from(
                            identity.certificate_chain().as_slice()[0].der().to_vec(),
                        ),
                        PrivateKeyDer::try_from(identity.private_key().secret_der().to_vec())
                            .unwrap(),
                        true,
                    )
                },
                |stage, observed| {
                    stages.push(stage);
                    port = port.or(observed);
                    anyhow::ensure!(stage != target, "cancelled");
                    Ok(())
                },
            )
        });
        assert_eq!(result.err().unwrap().to_string(), "cancelled");
        assert_eq!(stages.last(), Some(&target));
        drop(runtime);
        let port = port.unwrap();
        let _v4 = std::net::UdpSocket::bind(("127.0.0.1", port))?;
        let _v6 = std::net::UdpSocket::bind(("::1", port))?;
    }
    Ok(())
}
