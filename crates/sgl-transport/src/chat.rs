//! The protocol crate owns the envelope. Transport owns stream lifetime and completion.
use crate::{ChatFrame, ConnectionContext, Handler, Peer, SendError, frame::LIMIT};
use anyhow::Result;
use serde_json::json;
use sgl_protocol::{ChatSource, chat_body_len, decode_chat_body, encode_chat};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
    time::timeout,
};
use wtransport::{Connection, RecvStream, SendStream};

const CAPACITY: usize = 16;
const CLOSE: Duration = Duration::from_secs(2);

pub(super) fn rejection(reason: &'static str) -> ChatFrame {
    ChatFrame::outbound(json!({"v":1,"kind":"reject","reason":reason}))
        .expect("fixed chat rejection")
}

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
impl ChatWrite {
    fn receipt(frame: &ChatFrame) -> Self {
        let v = frame.value();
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

// Per outgoing stream, including the frame currently blocked in write_all.
// The lock covers admission and accounting only, never I/O or handler callbacks.
#[derive(Default, Clone, Copy)]
struct Counts {
    accepted: u64,
    completed: u64,
    full: u64,
    peak: u64,
    records: u64,
    record_peak: u64,
    record_callbacks: u64,
}

impl Counts {
    fn pending(&self) -> u64 {
        self.accepted - self.completed
    }

    fn admit(&mut self, record: bool) {
        self.accepted += 1;
        self.peak = self.peak.max(self.pending());
        if record {
            self.records += 1;
            self.record_peak = self.record_peak.max(self.records - self.record_callbacks);
        }
    }

    fn complete(&mut self, receipt: ChatWrite) {
        self.completed += 1;
        if matches!(receipt, ChatWrite::Record { .. }) {
            self.record_callbacks += 1;
        }
    }
}

#[derive(Clone)]
pub(super) struct Queue {
    counts: Arc<Mutex<Counts>>,
    tx: mpsc::Sender<ChatFrame>,
}
impl Queue {
    #[cfg(test)]
    pub(super) fn sample(&self) -> (u64, u64, u64, u64) {
        let c = *self.counts.lock().unwrap();
        (c.pending(), c.record_peak, c.full, c.record_callbacks)
    }

    fn new() -> (Self, mpsc::Receiver<ChatFrame>) {
        let (tx, rx) = mpsc::channel(CAPACITY);
        (
            Self {
                counts: Arc::default(),
                tx,
            },
            rx,
        )
    }

    pub(super) fn send(&self, frame: ChatFrame) -> Result<(), SendError> {
        let mut counts = self.counts.lock().unwrap();
        if self.tx.is_closed() || matches!(frame.value()["kind"].as_str(), Some("open" | "cancel"))
        {
            return Err(SendError::Closed);
        }
        if counts.pending() >= CAPACITY as u64 {
            counts.full += 1;
            return Err(SendError::Full);
        }
        let record = frame.value()["kind"] == "record";
        self.tx.try_send(frame).map_err(|err| match err {
            mpsc::error::TrySendError::Closed(_) => SendError::Closed,
            mpsc::error::TrySendError::Full(_) => SendError::Full,
        })?;
        counts.admit(record);
        Ok(())
    }
}

struct Scope<'a> {
    handler: &'a dyn Handler,
    ctx: ConnectionContext,
    id: u64,
    output: mpsc::Receiver<ChatFrame>,
    counts: Arc<Mutex<Counts>>,
}
impl Drop for Scope<'_> {
    fn drop(&mut self) {
        self.output.close();
        let c = *self.counts.lock().unwrap();
        self.handler.chat_closed(self.ctx, self.id);
        println!(
            "event=chat_transport accepted={} completed={} discarded={} peak={} full={} records={} record_peak={} record_callbacks={}",
            c.accepted,
            c.completed,
            c.pending(),
            c.peak,
            c.full,
            c.records,
            c.record_peak,
            c.record_callbacks
        );
    }
}

// encode_chat includes the prefix. Sending through the game encoder would add it twice.
async fn write(tx: &mut (impl AsyncWrite + Unpin), f: &ChatFrame) -> Result<()> {
    let bytes = encode_chat(f, ChatSource::Server)?;
    timeout(LIMIT, tx.write_all(&bytes)).await??;
    Ok(())
}

async fn reject(mut tx: SendStream, reason: &'static str) {
    let _ = timeout(CLOSE, async {
        if write(&mut tx, &rejection(reason)).await.is_ok() {
            let _ = tx.finish().await;
        }
    })
    .await;
}

async fn read(rx: &mut (impl AsyncRead + Unpin)) -> Option<ChatFrame> {
    let mut header = [0; 4];
    // An established channel may be idle. Once a frame starts, bound both reads.
    rx.read_exact(&mut header[..1]).await.ok()?;
    timeout(LIMIT, rx.read_exact(&mut header[1..]))
        .await
        .ok()?
        .ok()?;
    let mut body = vec![0; chat_body_len(header).ok()?];
    timeout(LIMIT, rx.read_exact(&mut body)).await.ok()?.ok()?;
    decode_chat_body(&body, ChatSource::Client).ok()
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
    let first = match timeout(LIMIT, read(&mut rx)).await {
        Err(_) => return reject(tx, "TIMEOUT").await,
        Ok(Some(f)) if f.value()["kind"] == "open" => f,
        _ => return reject(tx, "BAD_FRAME").await,
    };
    let (queue, output) = Queue::new();
    let counts = queue.counts.clone();
    peer.chat = Some(queue);
    let ctx = peer.context();
    let mut scope = Scope {
        handler,
        ctx,
        id,
        output,
        counts,
    };
    handler.handle_chat(&peer, id, first);
    let reader = async {
        while let Some(f) = read(&mut rx).await {
            if f.value()["kind"] == "open" {
                break;
            }
            // Only the room knows the active generation. A late close from
            // an earlier binding must not tear down this stream.
            let terminal = f.value()["kind"] == "cancel";
            handler.handle_chat(&peer, id, f);
            if terminal {
                break;
            }
        }
    };
    let writer = async {
        while let Some(f) = scope.output.recv().await {
            let terminal = matches!(f.value()["kind"].as_str(), Some("reject" | "close"));
            if write(&mut tx, &f).await.is_err() {
                break;
            }
            if terminal {
                scope.output.close();
            }
            let receipt = ChatWrite::receipt(&f);
            scope.counts.lock().unwrap().complete(receipt);
            handler.chat_written(ctx, id, receipt);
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
        if peer
            .lan
            .as_ref()
            .is_some_and(|g| !g.seated(peer.context().connection_id))
        {
            anyhow::bail!("seat required");
        }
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
    use sgl_protocol::{
        ChatSource::{Client, Server},
        decode_chat, decode_chat_body,
    };
    use tokio::io::duplex;

    #[tokio::test]
    async fn shared_type_and_exactly_one_prefix_for_all_outgoing_kinds() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../../protocol/chat-v1.examples.json")).unwrap();
        for value in cases["wire"]["accept"].as_array().unwrap() {
            if let Some(frame) = sgl_protocol::ChatFrame::outbound(value.clone()) {
                let mut bytes = Vec::new();
                write(&mut bytes, &frame).await.unwrap();
                assert_eq!(decode_chat(&bytes, Server).unwrap(), frame);
            } else {
                let client = decode_chat_body(value.to_string().as_bytes(), Client).unwrap();
                let mut bytes = Vec::new();
                assert!(write(&mut bytes, &client).await.is_err());
                assert!(bytes.is_empty());
            }
        }
    }

    #[tokio::test]
    async fn fragmented_and_adjacent_frames_use_client_contract() {
        let a = decode_chat_body(br#"{"v":1,"kind":"open","purpose":"tactics"}"#, Client).unwrap();
        let b = decode_chat_body(br#"{"v":1,"kind":"cancel"}"#, Client).unwrap();
        let bytes = [
            encode_chat(&a, Client).unwrap(),
            encode_chat(&b, Client).unwrap(),
        ]
        .concat();
        let (mut tx, mut rx) = duplex(2);
        let sender = async {
            tx.write_all(&bytes).await.unwrap();
            drop(tx);
        };
        let receiver = async {
            assert_eq!(read(&mut rx).await.unwrap(), a);
            assert_eq!(read(&mut rx).await.unwrap(), b);
            assert!(read(&mut rx).await.is_none());
        };
        tokio::join!(sender, receiver);
        let wrong_source = encode_chat(&rejection("TIMEOUT"), Server).unwrap();
        assert!(read(&mut wrong_source.as_slice()).await.is_none());
        for n in [
            0,
            1,
            3,
            4,
            bytes.len() - encode_chat(&b, Client).unwrap().len() - 1,
        ] {
            assert!(read(&mut &bytes[..n]).await.is_none());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn invalid_lengths_fail_before_body_and_partial_frames_expire() {
        for n in [0u32, 4097, u32::MAX] {
            let (mut tx, mut rx) = duplex(4);
            tx.write_all(&n.to_be_bytes()).await.unwrap();
            assert!(
                timeout(Duration::from_millis(10), read(&mut rx))
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        for part in [&[0u8][..], &[0, 0, 0, 1][..]] {
            let (mut tx, mut rx) = duplex(4);
            tx.write_all(part).await.unwrap();
            let start = tokio::time::Instant::now();
            assert!(read(&mut rx).await.is_none());
            assert!(start.elapsed() >= LIMIT);
        }
    }

    #[tokio::test]
    async fn blocked_write_holds_slot_and_old_queue_seals() {
        let (q, mut rx) = Queue::new();
        let f = || rejection("UNSUPPORTED");
        for _ in 0..CAPACITY {
            q.send(f()).unwrap();
        }
        let writing = rx.recv().await.unwrap();
        assert_eq!(q.send(f()), Err(SendError::Full));
        q.counts
            .lock()
            .unwrap()
            .complete(ChatWrite::receipt(&writing));
        q.send(f()).unwrap();
        let c = *q.counts.lock().unwrap();
        assert_eq!(
            (c.peak, c.pending(), c.full, c.record_callbacks),
            (16, 16, 1, 0)
        );
        drop(rx);
        assert_eq!(q.send(f()), Err(SendError::Closed));
    }
}
