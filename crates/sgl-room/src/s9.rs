//! 单次本机采样进程只有一个房间 actor。时间和序号不进入协议、快照或裁决缓存。

use sgl_protocol::Status;
use std::time::Instant;

pub(crate) struct Clock {
    origin: Instant,
    seq: u64,
    #[cfg(test)]
    pub(crate) trace: Option<tokio::sync::mpsc::UnboundedSender<(Instant, Instant, String)>>,
}

impl Clock {
    pub(crate) fn start() -> Self {
        let origin = Instant::now();
        println!("event=s9_timing version=1");
        Self {
            origin,
            seq: 0,
            #[cfg(test)]
            trace: None,
        }
    }

    pub(crate) fn record(&mut self, start: Instant, end: Instant, status: &Status) -> String {
        let (Some(from), Some(to)) = (
            start.checked_duration_since(self.origin),
            end.checked_duration_since(self.origin),
        ) else {
            return "event=s9_invalid".into();
        };
        if end < start {
            return "event=s9_invalid".into();
        }
        let result = match status {
            Status::Applied => "applied",
            Status::Duplicate => "duplicate",
            Status::Rejected => "rejected",
            Status::Noop => "noop",
        };
        self.seq += 1;
        let line = format!(
            "event=s9_play seq={} start_us={} end_us={} result={result}",
            self.seq,
            from.as_micros(),
            to.as_micros()
        );
        #[cfg(test)]
        if let Some(trace) = &self.trace {
            trace.send((start, end, line.clone())).unwrap();
        }
        line
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn monotonic_offsets_do_not_saturate_or_invent_samples() {
        let mut clock = Clock::start();
        let a = clock.origin + Duration::from_micros(80);
        let b = a + Duration::from_micros(15);
        assert_eq!(clock.record(b, a, &Status::Applied), "event=s9_invalid");
        for (index, (status, result)) in [
            (Status::Applied, "applied"),
            (Status::Rejected, "rejected"),
            (Status::Duplicate, "duplicate"),
            (Status::Noop, "noop"),
        ]
        .into_iter()
        .enumerate()
        {
            assert_eq!(
                clock.record(a, b, &status),
                format!(
                    "event=s9_play seq={} start_us=80 end_us=95 result={result}",
                    index + 1
                )
            );
        }
    }
}
