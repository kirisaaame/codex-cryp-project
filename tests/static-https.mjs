// A's opt-in check for the static HTTPS environment. No application data is sent.
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:tls';
import { certs, origin } from '../server/loopback-https.mjs';
import { serveStatic } from '../server/static.mjs';

const ca = readFileSync(new URL('ca.pem', certs));
const root = new X509Certificate(ca);
const leaf = new X509Certificate(readFileSync(new URL('server.pem', certs)));
const { hostname, port } = new URL(origin);
const now = Date.now();
if (!root.ca || leaf.ca || !leaf.verify(root.publicKey) || !leaf.checkHost(hostname)
    || ![root, leaf].every(cert => Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo))) {
  throw new Error('Check local static certificates, hostname and clock before testing the network.');
}

function probe(host) {
  return new Promise(resolve => {
    const socket = connect({
      host, port: Number(port), servername: hostname, minVersion: 'TLSv1.3',
      ca, rejectUnauthorized: true, signal: AbortSignal.timeout(5000),
    });
    let peer;
    let status = 'CLOSED_BEFORE_VERIFICATION';
    // On some Node versions the peer is only observable before a failed handshake
    // is torn down. This optional observation never authorizes the connection.
    socket.prependOnceListener('secure', () => {
      // On Node 24.15, calling getPeerX509Certificate here affects hostname verification.
      const raw = socket.getPeerCertificate()?.raw;
      if (raw) peer = new X509Certificate(raw);
    });
    socket.once('secureConnect', () => {
      peer = socket.getPeerX509Certificate();
      status = socket.authorized && peer?.raw.equals(leaf.raw) ? 'OK' : 'UNEXPECTED_CERTIFICATE';
      socket.end();
    });
    socket.once('error', error => { status = error.code ?? 'TLS_ERROR'; });
    socket.once('close', () => {
      // Keep the output free of PEMs, fingerprints and local issuer names.
      resolve({
        host, status,
        sameLeaf: peer?.raw.equals(leaf.raw) ?? null,
        sameIssuer: peer ? peer.issuer === leaf.issuer : null,
      });
    });
  });
}

const close = await serveStatic();
try {
  for (const host of ['127.0.0.1', '::1']) {
    const result = await probe(host);
    console.log(JSON.stringify(result));
    if (result.status !== 'OK') process.exitCode = 1;
  }
} finally {
  await close();
}
