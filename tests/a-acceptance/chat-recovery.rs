//! Exercise simultaneous backpressure on the receipt and record writers.
use super::*;

fn blocked_pair() -> (Chat, GameState, Instant) {
    let (mut chat, state, now) = confirmed();
    let mut blocked = vec![];
    let step = chat.submit(
        &state,
        Initiator,
        record(2),
        now,
        &mut |ChatTarget::Role(role), frame| {
            blocked.push((role, frame));
            ChatSend::Full
        },
    );
    assert!(chat.active() && step.closed.is_none() && step.queued == 0);
    assert!(blocked.contains(&(Initiator, receipt(2, RelayStatus::Queued))));
    assert!(blocked.iter().any(|f| matches!(
        f,
        (Responder, Out::Forward(ChatForward::Record { seq: 2, .. }))
    )));
    (chat, state, now)
}

#[test]
fn both_writers_recover_without_duplicates() {
    let (mut chat, _, _) = blocked_pair();
    let mut out = vec![];
    let step = chat.resume(&mut queue(&mut out));
    assert!(step.closed.is_none() && step.queued == 1);
    assert!(chat.active());
    assert!(chat.resume(&mut queue(&mut out)).closed.is_none());
    assert_eq!(out.len(), 2);
    assert_eq!(out[0], (Initiator, receipt(2, RelayStatus::Queued)));
    assert!(matches!(
        out[1],
        (Responder, Out::Forward(ChatForward::Record { seq: 2, .. }))
    ));
    assert_eq!(
        written(&mut chat, done(2)),
        [receipt(2, RelayStatus::Written)]
    );
    assert!(written(&mut chat, done(2)).is_empty());
}

#[test]
fn closed_on_receipt_retry_stops_forwarding_immediately() {
    let (mut chat, state, now) = blocked_pair();
    let mut probe = Probe::default();
    let step = chat.resume(&mut probe.writer(Initiator));
    assert_eq!(
        probe.accepted,
        [terminal(Responder)],
        "record forwarded after receipt returned Closed"
    );
    assert_eq!(step.queued, 0);
    probe.check(&mut chat, step, Responder);
    reopen(&mut chat, &state, now);
}

#[test]
fn closed_forward_drops_blocked_receipt_before_close() {
    let (mut chat, state, now) = confirmed();
    let mut blocked = false;
    let step = chat.submit(
        &state,
        Initiator,
        record(2),
        now,
        &mut |ChatTarget::Role(role), frame| {
            if role == Initiator {
                blocked |= frame == receipt(2, RelayStatus::Queued);
                ChatSend::Full
            } else {
                ChatSend::Closed
            }
        },
    );
    assert!(blocked);
    assert_eq!(step.closed, Some((1, Reason::Ended)));
    assert!(!chat.active());
    let mut out = vec![];
    for _ in 0..2 {
        assert!(chat.resume(&mut queue(&mut out)).closed.is_none());
    }
    assert_eq!(out, [terminal(Initiator)], "stale receipt ahead of close");
    assert!(written(&mut chat, done(2)).is_empty());
    reopen(&mut chat, &state, now);
}
