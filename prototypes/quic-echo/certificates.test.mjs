import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareCertificates } from '../../server/security/quic-certs.mjs';

test('S2 generates isolated fixtures, removes signing keys and checks cached material', t => {
  const parent = mkdtempSync(join(tmpdir(), 'sgl-b06-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const prepare = () => prepareCertificates(parent, true);
  const dir = prepare();
  const path = (kind, file = 'server.pem') => join(dir, kind, file);
  const cert = kind => new X509Certificate(readFileSync(path(kind)));
  const ca = new X509Certificate(readFileSync(path('trusted', 'ca.pem')));
  const now = Date.now();
  assert.equal(readdirSync(parent, { recursive: true }).some(name => name.endsWith('ca-key.pem')), false);
  for (const kind of ['trusted', 'untrusted', 'hostname', 'expired', 'future', 'mismatch']) {
    const leaf = cert(kind);
    assert.equal(leaf.verify(ca.publicKey), kind !== 'untrusted');
    assert.equal(leaf.subjectAltName, kind === 'hostname' ? 'DNS:invalid.local' : 'DNS:localhost');
    assert.equal(Date.parse(leaf.validTo) <= now, kind === 'expired');
    assert.equal(Date.parse(leaf.validFrom) > now, kind === 'future');
    assert.equal(leaf.checkPrivateKey(createPrivateKey(readFileSync(path(kind, 'server-key.pem')))), kind !== 'mismatch');
  }
  assert.throws(() => cert('corrupt'));
  prepare();
  assert.equal(cert('trusted').verify(ca.publicKey), true);
  writeFileSync(path('expired'), readFileSync(path('trusted')));
  writeFileSync(path('expired', 'server-key.pem'), readFileSync(path('trusted', 'server-key.pem')));
  assert.throws(prepare, /expired/);
});
