import tls from 'node:tls';
import { Duplex, PassThrough } from 'node:stream';
import { X509Certificate, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';

export function generateCertificate(directory, name, hostname) {
  const key = join(directory, `${name}-key.pem`), cert = join(directory, `${name}-cert.pem`);
  const config = join(directory, 'openssl.cnf');
  writeFileSync(config, '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=localhost\n');
  const args = ['req', '-config', config, '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '30', '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname}`];
  const result = spawnSync(process.env.OPENSSL_PATH || 'openssl', args, { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  if (result.error || result.status !== 0) throw new Error('无法生成测试证书。请安装 OpenSSL，或用 OPENSSL_PATH 指定可执行文件。');
  return { key, cert };
}
export async function createTlsLab() {
  const directory = await mkdtemp(join(tmpdir(), 'sgl-tls-'));
  let materials;
  try {
    materials = await Promise.all([['localhost', 'localhost'], ['wrong-host', 'invalid.local']].map(async ([name, host]) => {
      const paths = generateCertificate(directory, name, host);
      return { key: await readFile(paths.key), cert: await readFile(paths.cert) };
    }));
  } finally {
    // Only delete the exact temporary directory created by this function.
    if (dirname(resolve(directory)) === resolve(tmpdir()) && basename(directory).startsWith('sgl-tls-')) await rm(directory, { recursive: true, force: true });
  }
  // Test only the generated identities. A local HTTPS inspector can replace a
  // certificate on a loopback TCP connection, even when the CA is pinned.
  const sessions = new Set();
  const versions = { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' };
  const contexts = materials.map(m => tls.createSecureContext({ ...versions, ...m }));
  let closed = false;
  return {
    probe(kind) {
      if (closed) throw new Error('TLS lab closed');
      const index = kind === 'hostname' ? 1 : 0, material = materials[index];
      const runId = randomUUID(), eventId = randomUUID(), started = performance.now();
      return new Promise(resolveProbe => {
        let finished = false;
        // Two crossed streams keep this fixture local. Both sides run Node TLS.
        const upstream = new PassThrough(), downstream = new PassThrough();
        const peer = new tls.TLSSocket(Duplex.from({ readable: upstream, writable: downstream }),
          { isServer: true, secureContext: contexts[index] });
        const socket = tls.connect({ ...versions, socket: Duplex.from({ readable: downstream, writable: upstream }),
          servername: 'localhost', rejectUnauthorized: true, ca: kind === 'untrusted' ? [] : [material.cert] });
        const finish = (authorized, code, category) => {
          if (finished) return; finished = true;
          const protocol = authorized ? socket.getProtocol() : null;
          const cipher = authorized ? socket.getCipher()?.standardName ?? null : null;
          clearTimeout(timer);
          sessions.delete(cancel);
          socket.destroy();
          peer.destroy();
          resolveProbe({ run_id: runId, event_id: eventId, case: kind, source: 'server_runtime', executor: 'node_tls_probe',
            verified: authorized, blocked: !authorized && category === 'certificate_error', code, category,
            duration_ms: Math.round((performance.now() - started) * 1000) / 1000, protocol, cipher,
            certificate_fingerprint256: new X509Certificate(material.cert).fingerprint256 });
        };
        const cancel = () => finish(false, 'PROBE_CLOSED', 'transport_error');
        sessions.add(cancel);
        const timer = setTimeout(() => finish(false, 'PROBE_TIMEOUT', 'transport_error'), 3000);
        // Destroying a Duplex can emit a second abort error during cleanup.
        peer.on('error', () => finish(false, 'TLS_ERROR', 'transport_error'));
        socket.once('secureConnect', () => finish(socket.authorized, null, 'verified'));
        socket.on('error', error => finish(false, error.code || 'TLS_ERROR',
          ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(error.code) ? 'certificate_error' : 'transport_error'));
      });
    },
    async close() {
      closed = true;
      for (const cancel of sessions) cancel();
    },
  };
}
