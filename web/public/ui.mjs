export const $ = selector => document.querySelector(selector);
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const uid = () => crypto.randomUUID();
const icons = {
  bolt: '<path d="m13 2-8 12h6l-1 8 9-13h-7Z"/>',
  energy: '<path d="m12 2 8 5v10l-8 5-8-5V7Z"/><path d="m13 6-5 7h4l-1 5 5-8h-4Z"/>',
  shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z"/><path d="m8 11 3 3 5-6"/>',
  certificate: '<path d="M15 21H5V3h14v10M8 7h7M8 11h4"/><circle cx="17" cy="16" r="3"/><path d="m15 19-1 4 3-1 3 1-1-4"/>',
  cross: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6Z"/><path d="m4 4 2 2m12 12 2 2M4 20l2-2M18 6l2-2"/>',
  pulse: '<path d="m12 2 3 7 7 3-7 3-3 7-3-7-7-3 7-3Z"/><path d="m12 7 2 5-2 5-2-5Z"/>',
  swords: '<path d="m4 3 13 13M3 3h4l14 14-4 4L3 7Zm17 0-6 6m7-6h-4l-3 3M4 21l6-6M3 18l3 3m12-6 3 3"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3m1-16a3 3 0 0 1 0 6m5 10v-3a6 6 0 0 0-3-5"/>',
  layers: '<path d="m12 3 10 5-10 5L2 8Zm-9 9 9 5 9-5M3 17l9 5 9-5"/>',
  repeat: '<path d="m16 3 4 4-4 4M4 11V9a2 2 0 0 1 2-2h14M8 21l-4-4 4-4m12 0v2a2 2 0 0 1-2 2H4"/>',
  terminal: '<path d="M3 4h18v16H3Zm3 5 3 3-3 3m6 0h5"/>',
  settings: '<path d="m9 3-1 3-3 1-2 4 2 2v4l4 2 3-1 3 2 4-3v-4l2-2-2-4-4-1-1-3Z"/><circle cx="12" cy="12" r="3"/>',
  logout: '<path d="M9 3H4v18h5m6-15 6 6-6 6m-6-6h12"/>',
  activity: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  play: '<path d="m8 4 12 8-12 8Z"/>', pause: '<path d="M8 4v16M16 4v16"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h1M3 12h1M3 18h1"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v6h16v-6"/>',
  link: '<path d="m10 14 4-4m-6 6-2 2a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m4 0 2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" transform="translate(1 -1)"/>',
  close: '<path d="m5 5 14 14M19 5 5 19"/>',
  send: '<path d="m3 3 19 8-9 3-3 8Zm0 0 10 11"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  code: '<path d="m8 6-6 6 6 6m8-12 6 6-6 6m-3-16-2 20"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
  flask: '<path d="M8 3h8m-6 0v6l-7 10c-.5 1 .2 2 1.5 2h15c1.3 0 2-1 1.5-2L14 9V3M7 14h10"/>',
  lock: '<rect x="4.5" y="10" width="15" height="11.5" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  key: '<circle cx="16" cy="8" r="5"/><path d="m12 12-9 9v-5l7-7m-4 9 2 2m-1-6 2 2"/>',
  alert: '<path d="M10 4a2.3 2.3 0 0 1 4 0l8 15a1.3 1.3 0 0 1-1 2H3a1.3 1.3 0 0 1-1-2Z"/><path d="M12 9v5m0 3v.1"/>',
  message: '<path d="M20 15a3 3 0 0 1-3 3H9l-6 4V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3Z"/><path d="M7 8h9M7 12h6"/>',
  eye: '<path d="M2 12Q12 -3 22 12 12 27 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  server: '<rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/><path d="M8 7.5h.01M8 16.5h.01M12 7.5h4M12 16.5h4"/>',
};
export function icon(name) { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] ?? icons.info}</svg>`; }
export function hydrateIcons() { document.querySelectorAll('[data-icon]:not([data-hydrated])').forEach(el => { el.innerHTML = icon(el.dataset.icon); el.dataset.hydrated = '1'; }); }

export function notice(message, type = '') { $('#notice-text').textContent = message; $('#notice').className = `notice ${type}`; }
