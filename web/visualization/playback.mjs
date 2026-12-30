// Shared playback controls for the play trace and the tactical chat trace.
// Keeping pause/replay state in one place lets the right-column controls govern
// both panels without chat receiving any transport or Worker access.
const state = { paused: false, replayVersion: 0 };
const listeners = new Set();

export function playbackState() {
  return { paused: state.paused, replayVersion: state.replayVersion };
}

export function subscribePlayback(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(type) {
  const snapshot = playbackState();
  for (const listener of [...listeners]) {
    try { listener(type, snapshot); } catch { /* a broken view must not break playback controls */ }
  }
}

export function setPlaybackPaused(paused) {
  const next = Boolean(paused);
  if (state.paused === next) return;
  state.paused = next;
  notify('pause');
}

export function togglePlaybackPaused() {
  setPlaybackPaused(!state.paused);
}

// Replay starts a fresh read-only pass over already-collected UI events.
export function replayPlayback() {
  state.replayVersion += 1;
  state.paused = false;
  notify('replay');
}

// A new play trace or lifecycle reset releases a paused state. When playback was
// not paused this is a no-op, so normal event handling stays untouched.
export function resetPlayback() {
  if (!state.paused) return;
  state.paused = false;
  notify('reset');
}
