// Supplemental counts for B's two-room Firefox fixture. Only instrument its
// four isolated pages. Do not retain messages, raw frames or identifiers.
import assert from 'node:assert/strict';

function observeWorkers() {
  const rows = [];
  window.chatAudit = rows;
  window.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      this.row = { relay: [], received: [], terminated: 0 };
      rows.push(this.row);
    }
    postMessage(message, ...rest) {
      const { op, arg } = message;
      if (op === 'start') this.row.generation = arg.bound.generation;
      if (op === 'relay') this.row.relay.push([arg.generation, arg.direction, arg.seq, arg.status]);
      if (op === 'receive' && arg.kind === 'record') {
        this.row.received.push([arg.generation, arg.direction, arg.seq]);
      }
      return super.postMessage(message, ...rest);
    }
    terminate() {
      super.terminate();
      this.row.terminated++;
    }
  };
}

export async function observePair(browser, origin, checkRooms) {
  const pages = [];
  // Keep creation order, even if newPage resolves out of order. The fixture
  // uses slots 0,1 for the reopened room and 2,3 for the uninterrupted room.
  await checkRooms({
    newPage() {
      const ready = browser.newPage().then(async page => {
        await page.addInitScript(observeWorkers);
        return page;
      });
      pages.push(ready);
      return ready;
    },
  }, origin);
  return Promise.all(pages.map(async ready => (await ready).evaluate(() => window.chatAudit)));
}

// Specific to this fixture: it waits for both receipts before sending again
// and all four players leave before shutdown. Never combine different runs.
export function verifyPair(peers, lines) {
  assert.equal(peers.length, 4);
  let queued = 0, written = 0, received = 0, terminated = 0;
  for (const [index, rows] of peers.entries()) {
    const direction = index % 2 ? 'r2i' : 'i2r';
    const incoming = index % 2 ? 'i2r' : 'r2i';
    const perBinding = index < 2 ? 2 : 3;
    assert.equal(rows.length, index < 2 ? 2 : 1);
    for (const [i, row] of rows.entries()) {
      const gen = i + 1;
      assert.equal(row.generation, gen);
      assert.equal(row.terminated, 1);
      terminated += row.terminated;
      assert.equal(row.relay.length, perBinding * 2);
      assert.equal(row.received.length, perBinding);
      for (let seq = 1; seq <= perBinding; seq++) {
        const offset = (seq - 1) * 2;
        assert.deepEqual(row.relay[offset], [gen, direction, seq, 'queued']);
        assert.deepEqual(row.relay[offset + 1], [gen, direction, seq, 'written']);
        assert.deepEqual(row.received[seq - 1], [gen, incoming, seq]);
        queued++;
        written++;
        received++;
      }
    }
  }
  // Generation numbers repeat across rooms. Server logs contain no room
  // identity, so compare totals here and leave delivery checks to the peers.
  const bound = [], closed = [];
  let forwarded = 0, completed = 0, cleaned = 0, stops = 0;
  for (const line of lines) {
    if (line.startsWith('event=chat_bound ')) {
      bound.push(Number(/^event=chat_bound generation=(\d+)$/.exec(line)?.[1]));
    } else if (line.startsWith('event=chat_closed ')) {
      closed.push(Number(/^event=chat_closed generation=(\d+) cause=ENDED$/.exec(line)?.[1]));
    } else if (line.startsWith('event=chat_forwarded ')) {
      forwarded += Number(/^event=chat_forwarded records=([1-9]\d*)$/.exec(line)?.[1]);
    } else if (line.startsWith('event=chat_written ')) {
      completed += Number(/^event=chat_written records=([1-9]\d*)$/.exec(line)?.[1]);
      assert.ok(completed <= forwarded);
    } else if (line.startsWith('event=room_cleaned ')) {
      cleaned++;
    } else if (line.startsWith('event=room_shutdown ')) {
      stops++;
      assert.equal(cleaned, 2);
      assert.equal(line, 'event=room_shutdown rooms=0 connections=0 bindings=0 cache_entries=0 ai_tasks=0');
    }
  }
  assert.equal(stops, 1);
  assert.deepEqual(bound, [1, 1, 2]);
  assert.deepEqual(closed, [1, 1, 2]);
  assert.equal(forwarded, queued);
  assert.equal(completed, written);
  // B's checkReclaimed additionally verifies transport callbacks, room
  // shutdown/reclaim pairing, and that no transport records were discarded.
  return { bound, closed, queued, written, relayFrames: queued + written, received, terminated };
}
