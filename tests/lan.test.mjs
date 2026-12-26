import test from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { get } from 'node:http';
import { json } from 'node:stream/consumers';
import { createApp } from '../server/index.mjs';
import { addresses, allowRequest, cookieName, privateIP, selectAddress } from '../server/lan/access.mjs';
import { parseInvite } from '../server/lan/browser.mjs';
import { createIdentity } from '../server/lan/identity.mjs';

const address = '192.168.7.3', netmask = '255.255.255.0', token = 'ab'.repeat(32);
const host = address + ':3443', url = 'https://' + host;
const access = { secure: true, lan: { address, netmask, token } };
const headers = { host, origin: url, cookie: cookieName + '=' + token };
const socket = { localPort: 3443, remoteAddress: '192.168.7.82' };

test('LAN chooses only the selected private IPv4 adapter and refuses ambiguous defaults', () => {
  const entries = addresses({ A: [{ address, netmask }], B: [{ address: '10.2.3.4', netmask }],
    C: [{ address: '127.0.0.1', netmask }, { address: '169.254.0.1', netmask }] });
  assert.equal(entries.length, 2);
  assert.throws(() => selectAddress(undefined, entries));
  assert.throws(() => selectAddress('192.168.7.99', entries));
  assert.equal(selectAddress(address, entries).name, 'A');
  assert.equal(selectAddress(undefined, entries.slice(1)).name, 'B');
  assert.ok(privateIP('172.31.0.1'));
  for (const ip of ['0.0.0.0', '172.32.0.1', '172.15.2.3', '192.168.1.256', '::1', 'example.org']) {
    assert.equal(privateIP(ip), false);
  }
});

test('LAN restricts HTTPS and WSS by subnet, exact authority, same origin and current invitation', () => {
  const check = (changes, upgrade, options = access, connection = socket) =>
    allowRequest({ headers: { ...headers, ...changes }, socket: connection }, options, upgrade);
  assert.equal(check({ origin: undefined }, false), true);
  assert.equal(check({ origin: undefined }, true), false);
  for (const upgrade of [true, false]) {
    assert.equal(check({}, upgrade), true);
    for (const wrong of [{ host: 'localhost:3443' }, { host: address + ':3444' }, { origin: 'null' },
      { origin: 'http://' + host }, { cookie: undefined }, { cookie: cookieName + '=' + 'fa'.repeat(32) }]) {
      assert.equal(check(wrong, upgrade), false);
    }
    assert.equal(check({}, upgrade, { ...access, secure: false }), false);
    assert.equal(check({}, upgrade, access, { ...socket, remoteAddress: '192.168.8.82' }), false);
  }
});

test('default mode still listens only on loopback and LAN requires explicit TLS', async () => {
  const app = await createApp({ port: 0, lab: false });
  try {
    assert.equal(app.server.address().address, '127.0.0.1');
    // The OS may allocate a port reserved by Fetch. Exercise our own loopback server directly.
    const [response] = await once(get(app.url + '/api/health'), 'response');
    assert.equal(response.statusCode, 200);
    assert.equal((await json(response)).mode, 'local');
    assert.equal(allowRequest({ headers, socket }, { secure: false }), false);
  } finally { await app.close(); }
  await assert.rejects(createApp({ lan: { address, token }, lab: false }), /TLS/);
});

test('LAN invitation contains a public issuer for the selected IP only', () => {
  const { ca, tlsConfig } = createIdentity(address);
  const cert = new X509Certificate(tlsConfig.cert);
  assert.equal(cert.checkIP(address), address);
  assert.equal(cert.checkIP('192.168.7.9'), undefined);
  assert.ok(cert.verify(new X509Certificate(ca).publicKey));
  const data = { version: 1, url, token, ca };
  assert.equal(parseInvite(data).url, url);
  for (const wrong of [{ url: 'http://' + host }, { url: 'https://example.org' }, { url: url + '/extra' },
    { token: '' }, { ca: tlsConfig.cert.toString() }]) assert.throws(() => parseInvite({ ...data, ...wrong }));
});
