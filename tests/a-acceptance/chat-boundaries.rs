//! Room boundary cases for #19, run with chat-room.mjs <checkout> --extended.
use super::*;
use crate::chat::ChatTarget;

fn confirmed() -> (Chat, GameState, Instant) {
    let (mut chat, state, now) = ready();
    confirm_peer(&mut chat, &state, now);
    assert!(forwarded(
        &submit(&mut chat, &state, Initiator, record(1), now),
        1
    ));
    assert!(delivered(&mut chat, Direction::I2r, 1));
    (chat, state, now)
}

fn done(seq: u32) -> ChatWritten {
    ChatWritten::Record {
        generation: 1,
        direction: Direction::I2r,
        seq,
    }
}

fn receipt(seq: u32, status: RelayStatus) -> Out {
    Out::Relay {
        generation: 1,
        direction: Direction::I2r,
        seq,
        status,
    }
}

fn queue(out: &mut Vec<(Role, Out)>) -> impl FnMut(ChatTarget, Out) -> ChatSend + '_ {
    |ChatTarget::Role(target), msg| {
        out.push((target, msg));
        ChatSend::Queued
    }
}

#[test]
fn last_record_closes_only_after_its_own_completion() {
    let (mut chat, state, now) = confirmed();
    let last = u32::MAX;
    chat.set_next_seq(Initiator, last - 1);
    let mut out = vec![];
    for seq in [last - 1, last] {
        chat.submit(&state, Initiator, record(seq), now, &mut queue(&mut out));
        assert_eq!(out[0], (Initiator, receipt(seq, RelayStatus::Queued)));
        assert!(
            matches!(&out[1..], [(Responder, Out::Forward(ChatForward::Record {seq:n, ..}))] if *n == seq)
        );
        out.clear();
    }
    chat.submit(&state, Initiator, record(last), now, &mut queue(&mut out));
    // The last frame is not at the head yet. Reject premature and stale notifications.
    for wrong in [
        done(last),
        ChatWritten::Record {
            generation: 2,
            direction: Direction::I2r,
            seq: last - 1,
        },
    ] {
        chat.written(wrong, &mut queue(&mut out));
    }
    assert!(out.is_empty() && chat.active());
    chat.written(done(last - 1), &mut queue(&mut out));
    assert_eq!(out, [(Initiator, receipt(last - 1, RelayStatus::Written))]);
    out.clear();
    chat.written(done(last), &mut queue(&mut out));
    assert_eq!(out[0], (Initiator, receipt(last, RelayStatus::Written)));
    let close = Out::Close {
        generation: 1,
        reason: Reason::Limit,
    };
    assert!(
        out.len() == 3
            && out.contains(&(Initiator, close.clone()))
            && out.contains(&(Responder, close))
    );
    assert!(!chat.active());
    out.clear();
    chat.written(done(last), &mut queue(&mut out));
    chat.submit(&state, Initiator, record(last), now, &mut queue(&mut out));
    assert!(out.is_empty());
}

#[test]
fn full_recovers_in_order_without_new_input() {
    let (mut chat, state, now) = confirmed();
    let mut out = vec![];
    for seq in [2, 3] {
        chat.submit(&state, Initiator, record(seq), now, &mut |to, msg| {
            if matches!(msg, Out::Forward(_)) {
                ChatSend::Full
            } else {
                queue(&mut out)(to, msg)
            }
        });
    }
    assert_eq!(
        out,
        [
            (Initiator, receipt(2, RelayStatus::Queued)),
            (Initiator, receipt(3, RelayStatus::Queued))
        ]
    );
    out.clear();
    chat.resume(&mut queue(&mut out));
    chat.resume(&mut queue(&mut out));
    assert!(matches!(
        out.as_slice(),
        [
            (Responder, Out::Forward(ChatForward::Record { seq: 2, .. })),
            (Responder, Out::Forward(ChatForward::Record { seq: 3, .. }))
        ]
    ));
    out.clear();
    for seq in [2, 2, 3, 3] {
        chat.written(done(seq), &mut queue(&mut out));
    }
    assert_eq!(
        out,
        [
            (Initiator, receipt(2, RelayStatus::Written)),
            (Initiator, receipt(3, RelayStatus::Written))
        ]
    );
}

#[test]
fn queued_and_inflight_share_one_limit() {
    let (mut chat, state, now) = confirmed();
    let mut out = vec![];
    // Leave eight frames awaiting completion, then another eight at the room.
    for seq in 2..=18 {
        chat.submit(
            &state,
            Initiator,
            record(seq),
            now + Duration::from_secs(seq.into()),
            &mut |to, msg| {
                if seq >= 10 && matches!(msg, Out::Forward(_)) {
                    ChatSend::Full
                } else {
                    queue(&mut out)(to, msg)
                }
            },
        );
        if seq <= 17 {
            assert!(chat.active());
        }
    }
    assert!(!chat.active());
    assert_eq!(
        out.iter()
            .filter(|(_, msg)| matches!(msg, Out::Forward(_)))
            .count(),
        8
    );
    assert_eq!(
        out.iter()
            .filter(|(_, msg)| matches!(
                msg,
                Out::Relay {
                    status: RelayStatus::Queued,
                    ..
                }
            ))
            .count(),
        16
    );
    assert_eq!(
        out.iter()
            .filter(|(_, msg)| matches!(
                msg,
                Out::Close {
                    reason: Reason::Limit,
                    ..
                }
            ))
            .count(),
        2
    );
}

#[test]
fn closed_writer_never_replays_old_record_on_writable() {
    let (mut chat, state, now) = confirmed();
    chat.submit(&state, Initiator, record(2), now, &mut |_, msg| match msg {
        Out::Forward(_) => ChatSend::Closed,
        _ => ChatSend::Queued,
    });
    let mut out = vec![];
    chat.resume(&mut queue(&mut out));
    assert!(
        !out.iter().any(|(_, msg)| matches!(msg, Out::Forward(_))),
        "retried record after Closed"
    );
}

#[test]
fn written_receipt_survives_backpressure() {
    let (mut chat, state, now) = confirmed();
    let mut out = vec![];
    chat.submit(&state, Initiator, record(2), now, &mut queue(&mut out));
    assert_eq!(out.len(), 2);
    out.clear();
    chat.written(done(2), &mut |_, msg| {
        assert_eq!(msg, receipt(2, RelayStatus::Written));
        ChatSend::Full
    });
    chat.resume(&mut queue(&mut out));
    chat.resume(&mut queue(&mut out));
    assert_eq!(
        out,
        [(Initiator, receipt(2, RelayStatus::Written))],
        "lost or duplicated written receipt"
    );
}

#[test]
fn queued_receipt_survives_backpressure() {
    let (mut chat, state, now) = confirmed();
    let mut delivered = vec![];
    let queued = receipt(2, RelayStatus::Queued);
    chat.submit(&state, Initiator, record(2), now, &mut |target, msg| {
        if msg == queued {
            ChatSend::Full
        } else {
            queue(&mut delivered)(target, msg)
        }
    });
    chat.resume(&mut queue(&mut delivered));
    chat.resume(&mut queue(&mut delivered));
    assert_eq!(
        delivered
            .iter()
            .filter(|(role, msg)| *role == Initiator && msg == &queued)
            .count(),
        1
    );
}

#[test]
fn bound_is_delivered_to_both_or_binding_is_released() {
    let mut chat = Chat::new(ChatLimits::default());
    let state = fixture("F-NORMAL");
    let now = Instant::now();
    submit(&mut chat, &state, Initiator, In::Open, now);
    let mut delivered = vec![];
    chat.submit(&state, Responder, In::Open, now, &mut |target, msg| {
        if matches!(
            msg,
            Out::Bound {
                role: Responder,
                ..
            }
        ) {
            ChatSend::Full
        } else {
            queue(&mut delivered)(target, msg)
        }
    });
    chat.resume(&mut queue(&mut delivered));
    chat.resume(&mut queue(&mut delivered));
    if chat.active() {
        for seat in [Initiator, Responder] {
            assert_eq!(
                delivered
                    .iter()
                    .filter(|(role, msg)| *role == seat
                        && *msg
                            == Out::Bound {
                                generation: 1,
                                role: seat
                            })
                    .count(),
                1,
                "one-sided active binding"
            );
        }
    }
}

#[cfg(feature = "lifecycle")]
#[path = "chat-lifecycle.rs"]
mod lifecycle;
