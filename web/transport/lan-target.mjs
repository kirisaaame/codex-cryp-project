// The trusted page selects the launcher, never a URL supplied by the player.
export function lanTarget(origin = location.origin) {
  const page = new URL(origin);
  const ip = page.hostname;
  if (page.origin !== origin || page.protocol !== 'https:' || page.port !== '3443' ||
      !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d[\d.]*$/.test(ip) ||
      !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error('UNSUPPORTED');
  return 'https://' + ip + ':3444/game-chat';
}
