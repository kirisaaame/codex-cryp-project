import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { timingSafeEqual } from 'node:crypto';

export const cookieName = '__Host-sgl-lan';
const ipv4 = ip => ip.split('.').reduce((n, p) => (n << 8) | Number(p), 0);
export function privateIP(ip) {
  return typeof ip === 'string' && isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

export function addresses(interfaces = networkInterfaces()) {
  return Object.entries(interfaces).flatMap(([name, list]) => (list ?? [])
    .filter(i => !i.internal && privateIP(i.address) && isIPv4(i.netmask))
    .map(({ address, netmask }) => ({ name, address, netmask })));
}

export function selectAddress(ip, entries = addresses()) {
  const selected = ip ? entries.find(i => i.address === ip) : entries.length === 1 && entries[0];
  if (!selected) {
    const choices = entries.map(i => '  ' + i.address + '  ' + i.name).join('\n');
    throw new Error(choices ? '请指定本机与队友同网段的地址，运行 npm run lan -- <IPv4>\n' + choices
      : '没有可用的局域网 IPv4 地址。请检查 Wi-Fi 或有线网络。');
  }
  return selected;
}

export function sameNetwork(peer, lan) {
  return privateIP(peer) && ((ipv4(peer) ^ ipv4(lan.address)) & ipv4(lan.netmask)) === 0;
}

export function lanPeer(req, { secure, lan }) {
  const { host } = req.headers;
  const { remoteAddress: peer, localPort } = req.socket;
  const authority = lan.address + (localPort === 443 ? '' : ':' + localPort);
  return secure && host === authority && sameNetwork(peer, lan);
}

// Only the local mode accepts non-browser test clients without an Origin.
export function allowRequest(req, { secure, lan }, upgrade = false) {
  const { host, origin, cookie } = req.headers;
  const expected = (secure ? 'https://' : 'http://') + host;
  if (!lan) return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host ?? '')
    && (!upgrade || origin === undefined || origin === expected);

  if (!lanPeer(req, { secure, lan })) return false;
  if ((upgrade || origin !== undefined) && origin !== expected) return false;
  const provided = cookie?.split(/;\s*/).find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  if (typeof provided !== 'string' || !/^[a-f0-9]{64}$/.test(provided)) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(lan.token))
    || Boolean(lan.gate?.accept(provided, req.socket.remoteAddress, upgrade));
}
