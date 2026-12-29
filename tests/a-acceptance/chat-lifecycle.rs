//! Room lifecycle probes. No network, credentials or real message contents.
use super::*;
use crate::chat::Step;

// Closed permanently seals just this writer. The other role can still
// receive a terminal notification. Guard against recursive end/close.
#[derive(Default)]
struct Probe {
    accepted: Vec<(Role, Out)>,
    sealed: usize,
}

impl Probe {
    fn writer(&mut self, dead: Role) -> impl FnMut(ChatTarget, Out) -> ChatSend + '_ {
        move |ChatTarget::Role(target), frame| {
            if target == dead {
                self.sealed += 1;
                assert!(self.sealed <= 2, "repeated write after Closed");
                ChatSend::Closed
            } else {
                self.accepted.push((target, frame));
                ChatSend::Queued
            }
        }
    }

    fn check(&self, chat: &mut Chat, step: Step, survivor: Role) {
        assert_ne!(self.sealed, 0, "probe did not exercise Closed");
        assert_eq!(step.closed, Some((1, Reason::Ended)), "missing close event");
        assert!(!chat.active() && chat.pending_token().is_none());
        let mut extra = vec![];
        for _ in 0..2 {
            let again = chat.resume(&mut queue(&mut extra));
            assert!(again.closed.is_none());
            let late = chat.written(done(2), &mut queue(&mut extra));
            assert!(late.closed.is_none() && late.written == 0);
        }
        assert!(extra.is_empty(), "old data, receipt or duplicate close");
        let end = terminal(survivor);
        assert_eq!(self.accepted.iter().filter(|f| **f == end).count(), 1);
        assert_eq!(self.accepted.last(), Some(&end));
    }
}

fn terminal(role: Role) -> (Role, Out) {
    (
        role,
        Out::Close {
            generation: 1,
            reason: Reason::Ended,
        },
    )
}

#[test]
fn closed_bound_releases_both_seats() {
    let mut chat = Chat::new(ChatLimits::default());
    let state = fixture("F-NORMAL");
    let now = Instant::now();
    submit(&mut chat, &state, Initiator, In::Open, now);
    let mut probe = Probe::default();
    let step = chat.submit(
        &state,
        Responder,
        In::Open,
        now,
        &mut probe.writer(Responder),
    );
    probe.check(&mut chat, step, Initiator);
}

#[test]
fn closed_handshake_ends_generation() {
    let (mut chat, state, now) = normal();
    let mut probe = Probe::default();
    let step = chat.submit(
        &state,
        Initiator,
        handshake(Initiator, 1),
        now,
        &mut probe.writer(Responder),
    );
    probe.check(&mut chat, step, Initiator);
}

#[test]
fn closed_record_requires_fresh_binding() {
    let (mut chat, state, now) = confirmed();
    let mut probe = Probe::default();
    let step = chat.submit(
        &state,
        Initiator,
        record(2),
        now,
        &mut probe.writer(Responder),
    );
    probe.check(&mut chat, step, Initiator);
    assert!(submit(&mut chat, &state, Initiator, record(3), now).is_empty());
    reopen(&mut chat, &state, now);
}

#[test]
fn closed_queued_receipt_notifies_peer() {
    let (mut chat, state, now) = confirmed();
    let mut probe = Probe::default();
    let step = chat.submit(
        &state,
        Initiator,
        record(2),
        now,
        &mut probe.writer(Initiator),
    );
    probe.check(&mut chat, step, Responder);
    assert_eq!(probe.accepted, [terminal(Responder)]);
}

#[test]
fn closed_written_receipt_notifies_peer() {
    let (mut chat, state, now) = confirmed();
    let mut delivered = vec![];
    chat.submit(
        &state,
        Initiator,
        record(2),
        now,
        &mut queue(&mut delivered),
    );
    assert_eq!(delivered.len(), 2);
    let mut probe = Probe::default();
    let step = chat.written(done(2), &mut probe.writer(Initiator));
    probe.check(&mut chat, step, Responder);
}

#[test]
fn full_then_closed_discards_backlog_and_retries_peer_close_once() {
    let (mut chat, state, now) = confirmed();
    for seq in [2, 3] {
        chat.submit(
            &state,
            Initiator,
            record(seq),
            now,
            &mut |ChatTarget::Role(target), _| {
                if target == Responder {
                    ChatSend::Full
                } else {
                    ChatSend::Queued
                }
            },
        );
    }
    assert!(chat.active());
    let mut attempts = 0;
    let step = chat.resume(&mut |ChatTarget::Role(target), msg| {
        if target == Responder {
            if matches!(msg, Out::Forward(_)) {
                attempts += 1;
            }
            ChatSend::Closed
        } else {
            assert_eq!((target, msg), terminal(Initiator));
            ChatSend::Full
        }
    });
    assert_eq!(attempts, 1, "must stop at first Closed");
    assert_eq!(step.closed, Some((1, Reason::Ended)));
    assert!(!chat.active());
    let mut out = vec![];
    for _ in 0..2 {
        assert!(chat.resume(&mut queue(&mut out)).closed.is_none());
    }
    assert_eq!(out, [terminal(Initiator)]);
}

fn close_first() -> In {
    In::Close {
        generation: 1,
        reason: Reason::Ended,
    }
}

fn reopen(chat: &mut Chat, state: &GameState, now: Instant) {
    assert!(submit(chat, state, Initiator, In::Open, now).is_empty());
    let bound = submit(chat, state, Responder, In::Open, now);
    assert_eq!(bound.len(), 2);
    for role in [Initiator, Responder] {
        assert!(bound.contains(&Out::Bound {
            generation: 2,
            role
        }));
    }
    assert!(written(chat, done(2)).is_empty());
    for old in [close_first(), record(2), handshake(Initiator, 1)] {
        assert!(submit(chat, state, Initiator, old, now).is_empty());
    }
    assert!(chat.active());
    let fresh = In::Handshake {
        generation: 2,
        direction: Direction::I2r,
        step: 1,
        data: "AQIDBA==".into(),
    };
    let frames = submit(chat, state, Initiator, fresh, now);
    assert!(matches!(
        frames.as_slice(),
        [Out::Forward(ChatForward::Handshake {
            generation: 2,
            step: 1,
            ..
        })]
    ));
}

#[test]
fn explicit_close_then_reopen_ignores_late_generation_one() {
    let (mut chat, state, now) = confirmed();
    let mut out = vec![];
    chat.submit(&state, Initiator, record(2), now, &mut queue(&mut out));
    out.clear();
    let step = chat.submit(&state, Initiator, close_first(), now, &mut queue(&mut out));
    assert_eq!(step.closed, Some((1, Reason::Ended)));
    assert!(!chat.active());
    assert_eq!(out.len(), 2);
    assert!(out.contains(&terminal(Initiator)) && out.contains(&terminal(Responder)));
    reopen(&mut chat, &state, now);
}

#[cfg(feature = "recovery")]
#[path = "chat-recovery.rs"]
mod recovery;
