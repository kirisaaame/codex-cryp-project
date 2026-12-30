// Optional #43 acceptance for the redesigned page. Do not retain the state
// object, field values, identifiers, or any arbitrary text from the page.
export async function observePresentation(page) {
  await page.addInitScript(() => {
    const flags = { eventHistory: false, eventFingerprint: false, globalHistory: false, globalFingerprint: false };
    function inspect(source, state) {
      flags[source + 'History'] ||= Array.isArray(state?.history) && state.history.length > 0;
      flags[source + 'Fingerprint'] ||= Boolean(state?.fingerprint && typeof state.fingerprint !== 'boolean');
    }
    for (const type of ['sgl-chat-state', 'sgl-chat-trace']) {
      document.addEventListener(type, event => {
        inspect('event', event.detail?.state);
        // The observer may run before the panel's own event listener.
        queueMicrotask(() => inspect('global', window.__sglChatState));
      });
    }
    window.readPresentationFlags = () => {
      inspect('global', window.__sglChatState);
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
