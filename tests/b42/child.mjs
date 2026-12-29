// Independent of the browser and all physical interfaces. No machine trust changes.
import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { certs } from '../../server/loopback-https.mjs';
import { createIdentity, createLanChatIdentity } from '../../server/lan/identity.mjs';
import { startLanChatChild } from '../../server/lan/chat-child.mjs';

const ip = '192.168.20.1'; // Certificate subject only
const { ca, tlsConfig, quic } = createLanChatIdentity(ip);
const root = new X509Certificate(ca);
const [web, room] = [tlsConfig, quic].map(({ cert, key }) => {
  const leaf = new X509Certificate(cert);
  assert.ok(leaf.verify(root.publicKey) && leaf.checkIP(ip) === ip);
  assert.ok(leaf.checkPrivateKey(createPrivateKey(key)));
  return leaf;
});
assert.notEqual(web.serialNumber, room.serialNumber);
assert.ok(!web.publicKey.equals(room.publicKey));
assert.equal(createIdentity(ip).quic, undefined);

const pem = name => readFileSync(new URL(name + '.pem', certs));
const local = { address: '127.0.0.1', testPagePort: 3000, ca: pem('ca'),
  quic: { cert: pem('server'), key: pem('server-key') } };
for (const override of [
  { address: '0.0.0.0' }, { testPagePort: undefined },
  { ca }, { ca, quic }, { quic: { cert: local.quic.cert, key: quic.key } },
]) {
  await assert.rejects(startLanChatChild({ ...local, ...override }), /LAN_CHILD_UNAVAILABLE/);
}
const child = await startLanChatChild(local);
try {
  const first = child.reserveHost();
  const pending = first.takeTicket();
  first.cancel();
  await assert.rejects(pending, /UNAVAILABLE/);
  const next = child.reserveHost();
  const bytes = await next.takeTicket();
  assert.equal(bytes.length, 32);
  await assert.rejects(next.takeTicket(), /UNAVAILABLE/);
  assert.equal(child.publishedRoom(), null);
  assert.throws(() => child.reserveGuest(), /PHASE/);
  next.cancel();
  const replacement = await child.reserveHost().takeTicket();
  assert.ok(replacement.length === 32 && !bytes.every((v, i) => v === replacement[i]));
  replacement.fill(0);
  bytes.fill(0);
} finally {
  await child.close();
}
assert.ok((await child.exited).clean);
await child.close();
console.log('Two distinct IP leaves, invalid startup rejected, abort/reissue and clean stop passed');
