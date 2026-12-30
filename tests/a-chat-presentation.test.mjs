import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { observePresentation, checkPresentation } from './a-acceptance/chat-presentation.mjs';

// Exercise the exact script injected into Firefox, including both event types.
async function observer() {
  const listeners = new Map();
  const window = {};
  const document = { addEventListener: (type, fn) => listeners.set(type, fn) };
  await observePresentation({
    addInitScript: fn => runInNewContext('(' + fn.toString() + ')()', { document, window, queueMicrotask }),
  });
  const summary = {
    available: true, pending: false, started: true, ended: false, error: null,
    hasFingerprint: true, localVerified: true, peerConfirmed: true, confirmSent: true,
  };
  const delivery = { node: 'deliver', source: 'receiver', result: 'delivered', direction: 'i2r', seq: 1 };
  return {
    window, evaluate: () => window.readPresentationFlags(),
    state: extra => listeners.get('sgl-chat-state')({ detail: { summary, ...extra } }),
    trace: extra => listeners.get('sgl-chat-trace')({
      detail: { summary, selected: null, events: [delivery], activity: true, ...extra },
    }),
    summary, delivery,
  };
}

test('both pages must observe a valid summary, handshake and message delivery', async () => {
  const a = await observer(), b = await observer();
  a.state();
  a.trace();
  const absent = await checkPresentation([a, b]);
  assert.ok(absent.missingState && absent.missingTrace && absent.missingHandshake && absent.missingDelivery);
  b.state({ summary: { ...b.summary, hasFingerprint: false } });
  b.trace({ events: [] });
  const empty = await checkPresentation([a, b]);
  assert.ok(empty.missingHandshake && empty.missingDelivery);
  b.state();
  b.trace();
  assert.ok(!Object.values(await checkPresentation([a, b])).some(Boolean));
});

test('reject extra fields, values outside the allowlist and global chat state even after a good render', async () => {
  for (const extra of [{ history: [] }, { hasFingerprint: 'x' }, { error: 'x' }]) {
    const page = await observer();
    page.state({ summary: { ...page.summary, ...extra } });
    page.state();
    assert.equal(page.evaluate().invalidSummary, true);
  }
  for (const extra of [{ alias: 'x' }, { seq: 0 }, { result: 'x' }, { direction: 'x' }, { source: 'sender' }]) {
    const page = await observer();
    page.trace({ events: [{ ...page.delivery, ...extra }] });
    page.trace();
    assert.equal(page.evaluate().invalidTrace, true);
  }
  const page = await observer();
  page.state({ state: { history: [1], fingerprint: 'x' } });
  page.window.__sglChatState = {};
  await Promise.resolve();
  delete page.window.__sglChatState;
  const flags = page.evaluate();
  assert.ok(flags.eventHistory && flags.eventFingerprint && flags.unexpectedDetail && flags.globalState);
  assert.ok(Object.values(flags).every(value => typeof value === 'boolean'));
});
