// This module is the entry selector served only by the dedicated LAN HTTPS
// listener. The static, local Node and WSS listeners keep their own selector.
import { openLanWebTransport, transportName } from '/transport/webtransport.mjs';
import { state } from '/game/view.mjs';

state.lan = true;
export const entryMode = () => 'lan-chat';

export function selectTransport(mode) {
  if (mode !== 'lan-chat') throw new Error('UNSUPPORTED');
  return { openTransport: openLanWebTransport, transportName };
}
