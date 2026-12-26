// A's browser check is independent of the original Node HTTPS tests.
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { withFirefox } from '../prototypes/quic-echo/firefox.mjs';
import { certs, origin } from '../server/loopback-https.mjs';
import { prepareCertificates } from '../server/security/quic-certs.mjs';
import { serveStatic } from '../server/static.mjs';

let close;
before(async () => {
  assert.equal(origin, 'https://localhost:3000');
  prepareCertificates(fileURLToPath(new URL('../', certs)), false);
  close = await serveStatic();
});
after(async () => { await close?.(); });

function checkPage(trust, check) {
  return withFirefox(async browser => {
    const page = await browser.newPage({ ignoreHTTPSErrors: false, javaScriptEnabled: false });
    page.setDefaultNavigationTimeout(8000);
    await check(page);
  }, { trust });
}

test('a fresh Firefox profile without the project CA rejects localhost', () =>
  checkPage(false, page => assert.rejects(page.goto(origin), /SEC_ERROR_UNKNOWN_ISSUER/)));

test('Firefox verifies the project identity and loads the actual static pages over TLS 1.3', () =>
  checkPage(true, async page => {
    const ca = new X509Certificate(readFileSync(new URL('ca.pem', certs)));
    const leaf = new X509Certificate(readFileSync(new URL('server.pem', certs)));
    for (const [path, source] of [
      ['/', '../web/public/index.html'],
      ['/frames', '../prototypes/quic-echo/public/frames.html'],
    ]) {
      const response = await page.goto(origin + path);
      assert.equal(response.url(), origin + path);
      assert.equal(response.status(), 200);
      const peer = await response.serverAddr();
      assert.ok(['127.0.0.1', '::1'].includes(peer.ipAddress));
      assert.equal(peer.port, 3000);
      const tls = await response.securityDetails();
      assert.equal(tls.protocol, 'TLS 1.3');
      assert.equal(tls.subjectName, 'localhost');
      assert.equal(tls.issuer, ca.toLegacyObject().subject.CN);
      assert.equal(tls.validFrom, Date.parse(leaf.validFrom) / 1000);
      assert.equal(tls.validTo, Date.parse(leaf.validTo) / 1000);
      assert.deepEqual(await response.body(), readFileSync(new URL(source, import.meta.url)));
    }
  }));

test('the trusted CA does not authorize either IP address as a hostname', () =>
  checkPage(true, async page => {
    for (const host of ['127.0.0.1', '[::1]']) {
      await assert.rejects(page.goto('https://' + host + ':3000/'), /SSL_ERROR_BAD_CERT_DOMAIN/);
    }
  }));
