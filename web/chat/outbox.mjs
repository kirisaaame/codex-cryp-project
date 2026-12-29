// One instance per Worker binding. Only sequence numbers and timestamps survive a send.
export function createOutbox({ generation, outgoingDirection }, now = () => performance.now()) {
  const pending = new Set(), recent = [];
  let ended = false, last = 0;
  return {
    send(message, seal) {
      if (ended) return { code: 'ENDED' };
      const { seq, kind } = message;
      if (message.generation !== generation || message.direction !== outgoingDirection ||
          seq !== last + 1 || (seq === 1) !== (kind === 'confirm')) return { code: 'BAD_ORDER' };
      const time = now();
      while (recent.length && time - recent[0] >= 1000) recent.shift();
      if (pending.size >= 16 || recent.length >= 5 || seq > 0xffffffff) return { code: 'LIMIT' };
      // The confirmation consumes a pending slot but no user-message rate allowance.
      pending.add(seq);
      if (kind !== 'confirm') recent.push(time);
      last = seq;
      // Synchronous. A seal failure is fatal to the binding, never retry this sequence.
      return seal(message);
    },
    relay(frame) {
      return !ended && frame.kind === 'relay' && frame.status === 'written' &&
        frame.generation === generation && frame.direction === outgoingDirection &&
        pending.delete(frame.seq);
    },
    close() {
      ended = true;
      pending.clear();
      recent.length = 0;
    },
  };
}
