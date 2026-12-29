//! Component checks only. AQIDBA== stands in for opaque bytes. No real session is negotiated.
use crate::chat::Role::{Initiator, Responder};
use crate::chat::{
    Chat, ChatForward, ChatInput as In, ChatLimits, ChatOutbound as Out, ChatReason as Reason,
    ChatSend, ChatWritten, Direction, RelayStatus, Role,
};
use sgl_domain::GameState;
use std::time::{Duration, Instant};

fn fixture(id: &str) -> GameState {
    let raw = std::fs::read_to_string(
        std::path::Path::new(env!("A_CHAT_FIXTURES")).join(format!("{id}.json")),
    )
    .unwrap();
    let mut value: serde_json::Value = serde_json::from_str(&raw).unwrap();
    serde_json::from_value(value["state"].take()).unwrap()
}

/// 写出闭包按传输层三态返回：这里恒为已入队。
fn submit(chat: &mut Chat, state: &GameState, role: Role, input: In, now: Instant) -> Vec<Out> {
    let mut out = vec![];
    chat.submit(state, role, input, now, &mut |_, msg| {
        out.push(msg);
        ChatSend::Queued
    });
    out
}

/// 整帧写完回调：只有记录会派生 `relay{written}`。
fn written(chat: &mut Chat, event: ChatWritten) -> Vec<Out> {
    let mut out = vec![];
    chat.written(event, &mut |_, msg| {
        out.push(msg);
        ChatSend::Queued
    });
    out
}

fn bind(id: &str) -> (Chat, GameState, Instant, Vec<Out>) {
    let now = Instant::now();
    let mut chat = Chat::new(ChatLimits::default());
    let state = fixture(id);
    let mut logs = submit(&mut chat, &state, Initiator, In::Open, now);
    logs.extend(submit(&mut chat, &state, Responder, In::Open, now));
    (chat, state, now, logs)
}

fn handshake(role: Role, i: u8) -> In {
    In::Handshake {
        generation: 1,
        direction: role.direction(),
        step: i,
        data: "AQIDBA==".into(),
    }
}

fn record(seq: u32) -> In {
    In::Record {
        generation: 1,
        direction: Direction::I2r,
        seq,
        data: "AQIDBA==".into(),
    }
}

fn normal() -> (Chat, GameState, Instant) {
    let (chat, state, now, logs) = bind("F-NORMAL");
    assert_eq!(
        logs,
        vec![
            Out::Bound {
                generation: 1,
                role: Initiator
            },
            Out::Bound {
                generation: 1,
                role: Responder
            }
        ]
    );
    (chat, state, now)
}

fn ready() -> (Chat, GameState, Instant) {
    let (mut chat, state, now) = normal();
    for (role, i) in [(Initiator, 1), (Responder, 2), (Initiator, 3)] {
        let logs = submit(&mut chat, &state, role, handshake(role, i), now);
        assert!(
            matches!(&logs[..], [Out::Forward(ChatForward::Handshake { step, .. })] if *step == i)
        );
        // 控制帧写完只释放占用，不派生回执。
        assert!(
            written(
                &mut chat,
                ChatWritten::Handshake {
                    generation: 1,
                    direction: role.direction(),
                    step: i,
                },
            )
            .is_empty(),
            "handshake {i} must not relay"
        );
    }
    (chat, state, now)
}

fn check_rejected(id: &str) {
    let (chat, _, _, logs) = bind(id);
    let rejected = logs
        .iter()
        .filter(|m| {
            matches!(
                m,
                Out::Reject {
                    reason: Reason::NotEligible
                }
            )
        })
        .count();
    let bound = logs
        .iter()
        .filter(|m| matches!(m, Out::Bound { .. }))
        .count();
    assert_eq!(
        (bound, rejected, chat.active()),
        (0, 2, false),
        "{id} (bound, rejected, active)"
    );
}

/// 交出记录帧：先 `relay{queued}` 再转发，写完之前没有 `relay{written}`。
fn forwarded(out: &[Out], expected: u32) -> bool {
    matches!(
        out,
        [
            Out::Relay { seq, status: RelayStatus::Queued, .. },
            Out::Forward(ChatForward::Record { seq: sent, .. })
        ] if *seq == expected && *sent == expected
    )
}

/// 写完回调恰好回一条同序号的 `relay{written}`。
fn delivered(chat: &mut Chat, direction: Direction, expected: u32) -> bool {
    matches!(
        written(
            chat,
            ChatWritten::Record {
                generation: 1,
                direction,
                seq: expected,
            },
        )
        .as_slice(),
        [Out::Relay { seq, status: RelayStatus::Written, .. }] if *seq == expected
    )
}

fn confirm_peer(chat: &mut Chat, state: &GameState, now: Instant) {
    let input = In::Record {
        generation: 1,
        direction: Direction::R2i,
        seq: 1,
        data: "AQIDBA==".into(),
    };
    assert!(forwarded(&submit(chat, state, Responder, input, now), 1));
    assert!(
        delivered(chat, Direction::R2i, 1),
        "confirmation must report written once"
    );
}

#[test]
fn normal_control() {
    let (mut chat, state, now) = ready();
    confirm_peer(&mut chat, &state, now);
    assert!(forwarded(
        &submit(&mut chat, &state, Initiator, record(1), now),
        1
    ));
    assert!(delivered(&mut chat, Direction::I2r, 1));
}

#[test]
fn dup_fixture_rejected() {
    check_rejected("F-DUP");
}

#[test]
fn forged_fixture_rejected() {
    check_rejected("F-FORGED");
}

fn bad_order(out: Vec<Out>) {
    let closed = out
        .iter()
        .filter(|m| {
            matches!(
                m,
                Out::Close {
                    reason: Reason::BadOrder,
                    ..
                }
            )
        })
        .count();
    let forwarded = out.iter().filter(|m| matches!(m, Out::Forward(_))).count();
    assert_eq!((closed, forwarded), (2, 0), "(bad_order, forwarded)");
}

#[test]
fn handshake_roles() {
    let (mut chat, state, now) = normal();
    bad_order(submit(
        &mut chat,
        &state,
        Responder,
        handshake(Responder, 1),
        now,
    ));
}

#[test]
fn record_stage() {
    let (mut chat, state, now) = normal();
    bad_order(submit(&mut chat, &state, Initiator, record(1), now));
}

#[test]
fn confirmation_plus_five() {
    let (mut chat, state, now) = ready();
    confirm_peer(&mut chat, &state, now);
    for i in 1..=6 {
        let out = submit(&mut chat, &state, Initiator, record(i), now);
        assert!(forwarded(&out, i), "limited at seq {i}");
        assert!(delivered(&mut chat, Direction::I2r, i), "written at {i}");
    }
    assert!(matches!(
        &submit(&mut chat, &state, Initiator, record(7), now)[0],
        Out::Close {
            reason: Reason::Limit,
            ..
        }
    ));
}

#[test]
fn aged_confirm_control() {
    let (mut chat, state, now) = ready();
    confirm_peer(&mut chat, &state, now);
    assert!(forwarded(
        &submit(&mut chat, &state, Initiator, record(1), now),
        1
    ));
    assert!(delivered(&mut chat, Direction::I2r, 1));
    let now = now + Duration::from_millis(1000);
    for i in 2..=6 {
        assert!(forwarded(
            &submit(&mut chat, &state, Initiator, record(i), now),
            i
        ));
        assert!(delivered(&mut chat, Direction::I2r, i), "written at {i}");
    }
    assert!(matches!(
        &submit(&mut chat, &state, Initiator, record(7), now)[0],
        Out::Close {
            reason: Reason::Limit,
            ..
        }
    ));
}

#[test]
fn stale_close_during_pending() {
    let (mut chat, state, now) = normal();
    let close = In::Close {
        generation: 1,
        reason: Reason::Cancelled,
    };
    submit(&mut chat, &state, Initiator, close.clone(), now);
    submit(&mut chat, &state, Initiator, In::Open, now);
    let token = chat.pending_token().unwrap();
    submit(&mut chat, &state, Initiator, close, now);
    assert_eq!(chat.pending_token(), Some(token));
    assert!(matches!(
        submit(&mut chat, &state, Responder, In::Open, now).first(),
        Some(Out::Bound { generation: 2, .. })
    ));
}

#[test]
fn other_member_leaves_while_pending() {
    let mut chat = Chat::new(ChatLimits::default());
    let state = fixture("F-NORMAL");
    submit(&mut chat, &state, Initiator, In::Open, Instant::now());
    let step = chat.leave(Responder, &mut |_, _| ChatSend::Queued);
    assert!(
        !chat.active() && step.deadline.is_none(),
        "pending left behind"
    );
}

#[cfg(feature = "boundaries")]
#[path = "chat-boundaries.rs"]
mod boundaries;
