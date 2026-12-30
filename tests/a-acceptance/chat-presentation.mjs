// Optional #43 acceptance for the redesigned page. Keep only flags, never
// snapshots, event objects, or sample strings from the browser.
export async function observePresentation(page) {
  await page.addInitScript(() => {
    const flags = {
      eventHistory: false, eventFingerprint: false, globalHistory: false, globalFingerprint: false,
      globalState: false, unexpectedDetail: false, invalidSummary: false, invalidTrace: false,
      missingState: true, missingTrace: true, missingHandshake: true, missingDelivery: true,
    };
    const errors = new Set([
      'UNSUPPORTED', 'NOT_ELIGIBLE', 'ALREADY_OPEN', 'CANCELLED', 'TIMEOUT', 'ENDED',
      'BAD_FRAME', 'BAD_ORDER', 'HANDSHAKE_FAILED', 'UNVERIFIED', 'STALE', 'DUPLICATE',
      'GAP', 'AUTH_FAILED', 'INVALID_CONTENT', 'EXPIRED', 'LIMIT',
    ]);
    const outcomes = {
      select: ['client', 'game', 'tactics'], handshake: ['client', 'started'],
      derive: ['client', 'ready'], verify: ['client', 'pending', 'verified'],
      encrypt: ['sender', 'sealed', 'written'], relay: ['server', 'queued', 'written'],
      authenticate: ['receiver', 'passed', 'failed'], deliver: ['receiver', 'delivered'],
      block: null,
    };
    const booleans = ['available', 'pending', 'started', 'ended', 'hasFingerprint',
      'localVerified', 'peerConfirmed', 'confirmSent'];
    const exact = (object, names) => object !== null && typeof object === 'object' &&
      !Array.isArray(object) && Reflect.ownKeys(object).length === names.length &&
      names.every(name => Object.hasOwn(object, name));
    const validSummary = s => exact(s, [...booleans, 'error']) &&
      booleans.every(name => typeof s[name] === 'boolean') && (s.error === null || errors.has(s.error));
    const known = node => typeof node === 'string' && Object.hasOwn(outcomes, node);
    function validEvent(e) {
      if (!known(e?.node)) return false;
      const { node, source, result, direction, seq } = e;
      const fields = ['node', 'source', 'result'];
      if (node === 'block') {
        if (!['client', 'sender', 'receiver', 'server'].includes(source) || !errors.has(result)) return false;
        if (exact(e, fields)) return true;
      } else {
        const [actor, ...results] = outcomes[node];
        if (actor !== source || !results.includes(result)) return false;
        if (!['encrypt', 'relay', 'authenticate', 'deliver'].includes(node)) return exact(e, fields);
      }
      return exact(e, [...fields, 'direction', 'seq']) && ['i2r', 'r2i'].includes(direction) &&
        Number.isInteger(seq) && seq >= 1 && seq <= 0xffffffff;
    }
    function inspect(source, state) {
      flags[source + 'History'] ||= Array.isArray(state?.history) && state.history.length > 0;
      flags[source + 'Fingerprint'] ||= Boolean(state?.fingerprint && typeof state.fingerprint !== 'boolean');
    }
    function inspectGlobal() {
      flags.globalState ||= window.__sglChatState != null;
      inspect('global', window.__sglChatState);
    }
    for (const type of ['sgl-chat-state', 'sgl-chat-trace']) {
      document.addEventListener(type, ({ detail }) => {
        queueMicrotask(inspectGlobal);
        inspect('event', detail?.state);
        const trace = type === 'sgl-chat-trace';
        flags.unexpectedDetail ||= !exact(detail, trace ? ['summary', 'events', 'selected', 'activity'] : ['summary']);
        if (!validSummary(detail?.summary)) {
          flags.invalidSummary = true;
          return;
        }
        if (!trace) {
          flags.missingState = false;
          if (detail.summary.hasFingerprint) flags.missingHandshake = false;
          return;
        }
        const { events, selected, activity } = detail;
        if (!Array.isArray(events) || !events.every(validEvent) ||
            (selected !== null && !known(selected)) || typeof activity !== 'boolean') {
          flags.invalidTrace = true;
          return;
        }
        flags.missingTrace = false;
        if (events.some(e => e.node === 'deliver')) flags.missingDelivery = false;
      });
    }
    window.readPresentationFlags = () => {
      inspectGlobal();
      return { ...flags };
    };
  });
}

export async function selectedTopic(page, kind) {
  const tab = page.locator('[data-flow-tab="' + kind + '"][aria-selected=true]');
  try {
    await tab.waitFor({ state: 'attached', timeout: 1800 });
    return true;
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    return false;
  }
}

export async function checkPresentation(pages) {
  const flags = await Promise.all(pages.map(page => page.evaluate(() => window.readPresentationFlags())));
  return Object.fromEntries(Object.keys(flags[0]).map(key => [key, flags.some(f => f[key])]));
}

// Check the node number separately from the sidebar's experiment number.
// The caller compares message, event and commit counts across the interaction.
export async function checkFocus(page) {
  const nodes = page.locator('#chat-trace-nodes button');
  const num = page.locator('#chat-focal-step');
  const wrong = [];
  for (let i = 0; i < 9; i++) {
    await nodes.nth(i).click();
    if ((await num.textContent()).trim() !== String(i + 1).padStart(2, '0')) wrong.push(i + 1);
  }
  return wrong;
}
