import tls from 'node:tls';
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
  const servers = [], sockets = new Set();
  try {
    for (const material of materials) {
      const server = tls.createServer({ ...material, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }, socket => socket.end());
      server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
      server.on('tlsClientError', () => {});
      await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); }); servers.push(server);
    }
  } catch (error) { for (const server of servers) server.close(); throw error; }
  return {
    probe(kind) {
      const index = kind === 'hostname' ? 1 : 0, material = materials[index], server = servers[index];
      const runId = randomUUID(), eventId = randomUUID(), started = performance.now();
      return new Promise(resolveProbe => {
        let finished = false;
        const socket = tls.connect({ host: '127.0.0.1', port: server.address().port, servername: 'localhost',
          rejectUnauthorized: true, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
          ...(kind === 'hostname' || kind === 'trusted' ? { ca: material.cert } : {}) });
        const finish = (authorized, code, category) => {
          if (finished) return; finished = true;
          const protocol = authorized ? socket.getProtocol() : null;
          const cipher = authorized ? socket.getCipher()?.standardName ?? null : null;
          socket.destroy();
          resolveProbe({ run_id: runId, event_id: eventId, case: kind, source: 'server_runtime', executor: 'node_tls_probe',
            verified: authorized, blocked: !authorized && category === 'certificate_error', code, category,
            duration_ms: Math.round((performance.now() - started) * 1000) / 1000, protocol, cipher,
            certificate_fingerprint256: new X509Certificate(material.cert).fingerprint256 });
        };
        socket.setTimeout(3000, () => finish(false, 'PROBE_TIMEOUT', 'transport_error'));
        socket.once('secureConnect', () => finish(socket.authorized, null, 'verified'));
        socket.once('error', error => finish(false, error.code || 'TLS_ERROR',
          ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(error.code) ? 'certificate_error' : 'transport_error'));
      });
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await Promise.all(servers.map(server => new Promise(resolveClose => server.close(resolveClose))));
    },
  };
}
