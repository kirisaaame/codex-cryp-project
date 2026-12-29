//! #19 room callbacks on real game connections. Only the chat writers are mocked.
use super::*;
use sgl_protocol::{Body, WebBody};
use sgl_room::{ChatInput, ChatOutbound, ChatReason, ChatSend, Sink};

struct Writer(Uuid, Mutex<Vec<ChatOutbound>>);
impl Sink for Writer {
    fn connection_id(&self) -> Uuid {
        self.0
    }
    fn send_chat(&self, frame: ChatOutbound) -> ChatSend {
        self.1.lock().unwrap().push(frame);
        ChatSend::Queued
    }
    fn send(&self, _: Option<Uuid>, _: Body) -> bool {
        unreachable!("game uses Peer")
    }
    fn send_and_finish(&self, _: Option<Uuid>, _: Body) -> bool {
        unreachable!("game uses Peer")
    }
    fn mark_joined(&self) -> bool {
        unreachable!("game uses Peer")
    }
    fn send_web(&self, _: Uuid, _: WebBody) -> bool {
        unreachable!("game uses Peer")
    }
}

#[derive(Clone, Copy)]
enum Scenario {
    Current,
    Full,
    OldInput,
    OldCancel,
    PendingCancel,
    CurrentCancel,
}

async fn exercise(case: Scenario) -> Result<()> {
    let (mut config, id) = fixed("F-NORMAL.json")?;
    config.queue = 2;
    serve(config, id, 0, async |lab| run_case(lab, case).await).await
}

async fn run_case(lab: &Lab, case: Scenario) -> Result<()> {
    let (mut a, mut b) = lab.pair().await?;
    let one = Arc::new(Writer(a.context().connection_id, Mutex::default()));
    let two = Arc::new(Writer(b.context().connection_id, Mutex::default()));
    let room = &lab.service;
    let before = room.metrics();
    for generation in 1..=2 {
        let stream = u64::from(generation);
        room.chat(&one, stream, ChatInput::Open);
        if generation == 2 && matches!(case, Scenario::PendingCancel | Scenario::CurrentCancel) {
            sync(&mut a).await?;
            ensure!(room.metrics().chat_active == 1);
            let current = matches!(case, Scenario::CurrentCancel);
            let source = if current { stream } else { 1 };
            room.chat(&one, source, ChatInput::Cancel);
            sync(&mut b).await?;
            let m = room.metrics();
            println!(
                "a_result=pending_cancel stream={source} active={} closed={}",
                m.chat_active, m.chat_closed
            );
            ensure!(
                m.chat_closed == 1 && m.chat_active == usize::from(!current),
                "cancel affected the wrong pending request"
            );
            if current {
                room.chat(&one, stream, ChatInput::Open);
            }
        }
        room.chat(&two, stream, ChatInput::Open);
        sync(&mut b).await?;
        ensure!(room.metrics().chat_active == 1 && room.metrics().chat_bindings == stream);
        for writer in [&one, &two] {
            let frames = std::mem::take(&mut *writer.1.lock().unwrap());
            ensure!(
                matches!(frames.as_slice(),[ChatOutbound::Bound{generation:g,..}] if *g==generation)
            );
        }
        if generation == 2 {
            if matches!(case, Scenario::OldCancel) {
                room.chat(&one, 1, ChatInput::Cancel);
                sync(&mut a).await?;
                let m = room.metrics();
                println!(
                    "a_result=old_cancel active={} closed={}",
                    m.chat_active, m.chat_closed
                );
                ensure!(
                    m.chat_active == 1 && m.chat_closed == 1,
                    "old cancel ended the current binding"
                );
            }
            if matches!(case, Scenario::OldInput) {
                // An old frame must not change which stream owns the next close.
                room.chat(
                    &one,
                    1,
                    ChatInput::Close {
                        generation: 1,
                        reason: ChatReason::Ended,
                    },
                );
                sync(&mut a).await?;
                let m = room.metrics();
                println!(
                    "a_result=after_old_frame active={} closed={}",
                    m.chat_active, m.chat_closed
                );
                ensure!(
                    m.chat_active == 1 && m.chat_closed == 1,
                    "old input closed generation two"
                );
            }
            room.chat_closed(one.0, 1);
            sync(&mut a).await?;
            let m = room.metrics();
            println!(
                "a_result=after_old active={} closed={}",
                m.chat_active, m.chat_closed
            );
            ensure!(
                m.chat_active == 1 && m.chat_closed == 1,
                "old callback closed generation two"
            );
        }
        if generation == 1 && matches!(case, Scenario::Full) {
            // Single-thread runtime. No yield between filling both slots and reporting FIN.
            room.chat_writable(one.0);
            room.chat_writable(two.0);
        }
        room.chat_closed(one.0, stream);
        sync(&mut b).await?;
        // Allow an asynchronous retry after the actor drains its queue.
        if generation == 1 && matches!(case, Scenario::Full) && room.metrics().chat_active != 0 {
            let _ = timeout(Duration::from_secs(1), async {
                while room.metrics().chat_active != 0 {
                    sleep(Duration::from_millis(10)).await;
                }
            })
            .await;
            sync(&mut b).await?;
        }
        let m = room.metrics();
        println!(
            "a_result=after_current generation={generation} active={} closed={}",
            m.chat_active, m.chat_closed
        );
        ensure!(
            m.chat_active == 0 && m.chat_closed == stream,
            "current close not processed"
        );
        ensure!(m.decided == before.decided && m.bindings == 2);
        one.1.lock().unwrap().clear();
        let notices = std::mem::take(&mut *two.1.lock().unwrap());
        ensure!(
            notices
                == [ChatOutbound::Close {
                    generation,
                    reason: ChatReason::Ended
                }]
        );
    }
    a.disconnect();
    b.disconnect();
    lab.finish(2, 1, 0).await
}

#[tokio::test(flavor = "current_thread")]
async fn chat_close_current() -> Result<()> {
    exercise(Scenario::Current).await
}
#[tokio::test(flavor = "current_thread")]
async fn chat_close_full() -> Result<()> {
    exercise(Scenario::Full).await
}
#[tokio::test(flavor = "current_thread")]
async fn chat_close_old_input() -> Result<()> {
    exercise(Scenario::OldInput).await
}

#[tokio::test(flavor = "current_thread")]
async fn chat_stream_current_cancel() -> Result<()> {
    exercise(Scenario::CurrentCancel).await
}
#[tokio::test(flavor = "current_thread")]
async fn chat_stream_old_cancel_pending() -> Result<()> {
    exercise(Scenario::PendingCancel).await
}
#[tokio::test(flavor = "current_thread")]
async fn chat_stream_old_cancel_bound() -> Result<()> {
    exercise(Scenario::OldCancel).await
}
