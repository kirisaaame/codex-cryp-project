//! Real loopback QUIC, ephemeral identity and ports. No local CA installation.
use super::*;
use rustls::RootCertStore;
use serde_json::{Value, json};
use sgl_protocol::{Body, Request, Uuid};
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

struct Mock(mpsc::UnboundedSender<Event>);
impl Handler for Mock {
    fn handle(&self, peer: &Peer, request: Request) {
        let id = request.id();
        self.0.send(Event::Request(peer.clone(), id)).unwrap();
        peer.send(Some(id), busy()).unwrap();
    }
    fn disconnected(&self, ctx: ConnectionContext) {
        self.0.send(Event::Closed(ctx)).unwrap();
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

#[tokio::test]
async fn two_sessions_order_targeting_fatal_fin_and_single_stream() -> Result<()> {
    timeout(Duration::from_secs(10), async {
        let identity = Identity::self_signed(["localhost"])?;
        let cert = CertificateDer::from(identity.certificate_chain().as_slice()[0].der().to_vec());
        let mut roots = RootCertStore::empty();
        roots.add(cert.clone())?;
        let server = Server::bind_with(0, |addr| {
            config_with_key(
                addr,
                Duration::from_secs(30),
                cert.clone(),
                PrivateKeyDer::try_from(identity.private_key().secret_der().to_vec()).unwrap(),
            )
        })?;
        let port = server.port();
        let (events, mut seen) = mpsc::unbounded_channel();
        let (stop, stopped) = oneshot::channel();
        let task = tokio::spawn(server.serve(Mock(events), async {
            stopped.await?;
            Ok(())
        }));
        let tls = wtransport::tls::client::build_default_tls_config(Arc::new(roots), None);
        let client = Endpoint::client(
            ClientConfig::builder()
                .with_bind_address(([127, 0, 0, 1], 0).into())
                .with_custom_tls(tls)
                .dns_resolver(Local(port))
                .build(),
        )?;
        let connect = || async {
            let url = format!("https://localhost:{port}/game");
            let c = client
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
            Ok::<_, anyhow::Error>((c, tx, rx, ctx))
        };
        let ((a, mut at, mut ar, ac), (b, mut bt, mut br, bc)) =
            tokio::try_join!(connect(), connect())?;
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
        let Some(Event::Request(pa, got)) = seen.recv().await else {
            panic!()
        };
        assert_eq!((pa.context(), got), (ac, id));
        // Same command ID on another connection is still a separate delivery.
        frame::write(&mut bt, &join(id)).await?;
        receive(&mut br, 2, id, "SERVER_BUSY").await;
        let Some(Event::Request(pb, got)) = seen.recv().await else {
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
        assert!(matches!(seen.recv().await, Some(Event::Closed(c)) if c == ac));
        assert_eq!(pa.send(Some(id), busy()), Err(SendError::Closed));

        let last = Uuid::new_v4();
        frame::write(&mut bt, &join(last)).await?;
        bt.finish().await?;
        receive(&mut br, 4, last, "SERVER_BUSY").await;
        assert!(frame::read(&mut br).await?.is_none());
        b.closed().await;
        assert!(
            matches!(seen.recv().await, Some(Event::Request(p,i)) if p.context() == bc && i == last)
        );
        assert!(matches!(seen.recv().await, Some(Event::Closed(c)) if c == bc));

        let (extra, _tx, _rx, ctx) = connect().await?;
        let (mut illegal, _read) = extra.open_bi().await?.await?;
        let _ = frame::write(&mut illegal, &join(id)).await;
        extra.closed().await;
        assert!(matches!(seen.recv().await, Some(Event::Closed(c)) if c == ctx));

        // A retained room handle can finish an otherwise idle session. Its
        // clones cannot keep the writer alive or enqueue past the fatal reply.
        let (idle, mut tx, mut rx, ctx) = connect().await?;
        frame::write(&mut tx, &join(id)).await?;
        receive(&mut rx, 2, id, "SERVER_BUSY").await;
        let Some(Event::Request(peer, _)) = seen.recv().await else {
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
        assert!(matches!(seen.recv().await, Some(Event::Closed(c)) if c == ctx));
        stop.send(()).unwrap();
        task.await??;
        assert!(seen.recv().await.is_none());
        Ok(())
    })
    .await?
}
