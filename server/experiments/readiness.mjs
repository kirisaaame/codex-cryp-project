// One monotonic budget, from requesting the supervisor through the final
// ready record. Partial progress must neither reset it nor turn a late line
// into success if the event loop dispatches pipe data ahead of the timer.
export const limitMs = 8000;

export function readiness(mark, now = () => performance.now()) {
  const start = now();
  const elapsed = () => Math.ceil(now() - start);
  const pending = Promise.withResolvers();
  const report = { limit_ms: limitMs, last: 'spawn' };
  let timer;
  function settle(outcome, error) {
    if (report.outcome) return;
    clearTimeout(timer);
    report.elapsed_ms = elapsed();
    report.outcome = outcome;
    if (error) pending.reject(error);
    else pending.resolve();
  }
  function expired() {
    if (report.outcome) return true;
    if (now() - start < limitMs) return false;
    mark('ready_timeout');
    settle('timeout', new Error('隔离启动超时'));
    return true;
  }
  function arm() {
    if (!expired()) timer = setTimeout(arm, Math.ceil(limitMs - (now() - start)));
  }
  arm();
  return {
    report, promise: pending.promise, expired, elapsed,
    progress(stage) {
      if (expired()) return;
      report.last = stage;
      mark(stage);
      if (stage === 'ready') setImmediate(() => {
        if (!expired()) settle('ready');
      });
    },
    fail: error => settle('failed', error),
    cancel: () => settle('cancelled'),
  };
}
