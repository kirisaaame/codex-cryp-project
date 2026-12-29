//! Transport adapter for A's chat-v1 schema. The server never opens a record.
use crate::{ConnectionContext, Handler, Peer, SendError, frame};
use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, mpsc},
    time::timeout,
};
use wtransport::{Connection, RecvStream, SendStream};

const MAX: usize = 4096;
const CAPACITY: usize = 16;
const CLOSE: Duration = Duration::from_secs(2);
static WIRE: LazyLock<jsonschema::Validator> = LazyLock::new(|| {
    let schema =
        serde_json::from_str(include_str!("../../../protocol/chat-v1.schema.json")).unwrap();
    jsonschema::validator_for(&schema).expect("bundled chat contract")
});

// Deliberately no Debug for frame contents.
pub struct ChatFrame(Value);
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatWrite {
    Handshake {
        generation: u32,
        step: u8,
    },
    Record {
        generation: u32,
        direction: &'static str,
        seq: u32,
    },
    Control,
}
impl ChatFrame {
    pub fn value(&self) -> &Value {
        &self.0
    }
    pub fn outbound(value: Value) -> Option<Self> {
        Self::parse(&value.to_string(), false)
    }
    pub(crate) fn reject(reason: &str) -> Self {
        Self::outbound(json!({"v":1,"kind":"reject","reason":reason})).unwrap()
    }
    fn parse(text: &str, client: bool) -> Option<Self> {
        if text.len() > MAX {
            return None;
        }
        let value = sgl_protocol::parse_integer_json(text)?;
        let allowed = match value["kind"].as_str()? {
            "open" | "cancel" => client,
            "bound" | "reject" | "relay" => !client,
            "handshake" | "record" | "close" => true,
            _ => false,
        };
        if !allowed || !WIRE.is_valid(&value) {
            return None;
        }
        if let Some(data) = value["data"].as_str() {
            STANDARD.decode(data).ok()?;
        }
        Some(Self(value))
    }
    fn receipt(&self) -> ChatWrite {
        let v = &self.0;
        let number = |k: &str| v[k].as_u64().unwrap() as u32;
        match v["kind"].as_str() {
            Some("record") => ChatWrite::Record {
                generation: number("generation"),
                seq: number("seq"),
                direction: if v["direction"] == "i2r" {
                    "i2r"
                } else {
                    "r2i"
                },
            },
            Some("handshake") => ChatWrite::Handshake {
                generation: number("generation"),
                step: number("step") as u8,
            },
            _ => ChatWrite::Control,
        }
    }
}

type Item = (ChatFrame, OwnedSemaphorePermit);
#[derive(Clone)]
pub(super) struct Queue {
    slots: Arc<Semaphore>,
    tx: mpsc::Sender<Item>,
}
impl Queue {
    fn new() -> (Self, mpsc::Receiver<Item>) {
        let (tx, rx) = mpsc::channel(CAPACITY);
        (
            Self {
                slots: Arc::new(Semaphore::new(CAPACITY)),
                tx,
            },
            rx,
        )
    }
    pub(super) fn send(&self, frame: ChatFrame) -> Result<(), SendError> {
        if self.tx.is_closed() || matches!(frame.0["kind"].as_str(), Some("open" | "cancel")) {
            return Err(SendError::Closed);
        }
        // The permit remains held through write_all, including a stalled writer.
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| SendError::Full)?;
        self.tx.try_send((frame, permit)).map_err(|err| match err {
            mpsc::error::TrySendError::Closed(_) => SendError::Closed,
            mpsc::error::TrySendError::Full(_) => SendError::Full,
        })
    }
}

struct Scope<'a> {
    handler: &'a dyn Handler,
    ctx: ConnectionContext,
    id: u64,
    output: mpsc::Receiver<Item>,
}
impl Drop for Scope<'_> {
    fn drop(&mut self) {
        self.output.close();
        self.handler.chat_closed(self.ctx, self.id);
    }
}

async fn reject(mut tx: SendStream, reason: &str) {
    let _ = timeout(CLOSE, async {
        if frame::write(&mut tx, &ChatFrame::reject(reason).0.to_string())
            .await
            .is_ok()
        {
            let _ = tx.finish().await;
        }
    })
    .await;
}

async fn read(rx: &mut RecvStream) -> Option<ChatFrame> {
    let text = frame::read_bounded(rx, MAX).await.ok()??;
    ChatFrame::parse(&text, true)
}

async fn serve(
    mut tx: SendStream,
    mut rx: RecvStream,
    mut peer: Peer,
    id: u64,
    handler: &dyn Handler,
) {
    if rx.quic_stream().is_0rtt() {
        return;
    }
    let first = match timeout(frame::LIMIT, read(&mut rx)).await {
        Err(_) => return reject(tx, "TIMEOUT").await,
        Ok(Some(f)) if f.0["kind"] == "open" => f,
        _ => return reject(tx, "BAD_FRAME").await,
    };
    let (queue, output) = Queue::new();
    peer.chat = Some(queue);
    let ctx = peer.context();
    let mut scope = Scope {
        handler,
        ctx,
        id,
        output,
    };
    handler.handle_chat(&peer, id, first);
    let reader = async {
        while let Some(f) = read(&mut rx).await {
            if f.0["kind"] == "open" {
                break;
            }
            // Only the room knows the active generation. A late close from
            // an earlier binding must not tear down this stream.
            let terminal = f.0["kind"] == "cancel";
            handler.handle_chat(&peer, id, f);
            if terminal {
                break;
            }
        }
    };
    let writer = async {
        while let Some((f, permit)) = scope.output.recv().await {
            let terminal = matches!(f.0["kind"].as_str(), Some("reject" | "close"));
            if frame::write(&mut tx, &f.0.to_string()).await.is_err() {
                break;
            }
            if terminal {
                scope.output.close();
            }
            drop(permit);
            handler.chat_written(ctx, id, f.receipt());
            if terminal {
                let _ = timeout(CLOSE, tx.finish()).await;
                break;
            }
            // Level notification after every release avoids lost wakeups on Full.
            handler.chat_writable(ctx, id);
        }
    };
    tokio::select! { _ = reader => (), _ = writer => () }
}

// Both futures live inside the session guard. Dropping the game cancels them.
pub(super) async fn listen(conn: &Connection, peer: &Peer, handler: &dyn Handler) -> Result<()> {
    let mut id = 0u64;
    loop {
        let (tx, rx) = conn.accept_bi().await?;
        id = id.checked_add(1).expect("QUIC stream limit");
        let active = serve(tx, rx, peer.clone(), id, handler);
        let duplicates = async {
            while let Ok((tx, _rx)) = conn.accept_bi().await {
                reject(tx, "ALREADY_OPEN").await;
            }
        };
        tokio::select! { _ = active => (), _ = duplicates => return Ok(()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_contract_and_direction() {
        let cases: Value =
            serde_json::from_str(include_str!("../../../protocol/chat-v1.examples.json")).unwrap();
        for valid in [true, false] {
            for f in cases["wire"][if valid { "accept" } else { "reject" }]
                .as_array()
                .unwrap()
            {
                let text = f.to_string();
                let incoming = ChatFrame::parse(&text, true).is_some();
                let outgoing = ChatFrame::outbound(f.clone()).is_some();
                assert_eq!(incoming || outgoing, valid);
                if valid {
                    assert_eq!(
                        incoming,
                        !matches!(f["kind"].as_str(), Some("reject" | "bound" | "relay"))
                    );
                    assert_eq!(
                        outgoing,
                        !matches!(f["kind"].as_str(), Some("open" | "cancel"))
                    );
                }
            }
        }
        for text in [
            r#"{"v":1,"v":1,"kind":"cancel"}"#,
            r#"{"v":1e0,"kind":"cancel"}"#,
            r#"{"v":1,"kind":"record","direction":"i2r","generation":1,"seq":1,"data":"AB=="}"#,
        ] {
            assert!(ChatFrame::parse(text, true).is_none());
        }
    }

    #[tokio::test]
    async fn blocked_write_holds_slot_and_old_queue_seals() {
        let (q, mut rx) = Queue::new();
        let f = || ChatFrame::reject("UNSUPPORTED");
        for _ in 0..CAPACITY {
            q.send(f()).unwrap();
        }
        let writing = rx.recv().await.unwrap();
        assert_eq!(q.send(f()), Err(SendError::Full));
        drop(writing);
        q.send(f()).unwrap();
        drop(rx);
        assert_eq!(q.send(f()), Err(SendError::Closed));
    }
}
