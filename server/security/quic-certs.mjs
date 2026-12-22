import { execFileSync } from 'node:child_process';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const parent = fileURLToPath(new URL('../../local-data/certs/', import.meta.url));
const target = join(parent, 'quic');
const readCert = (dir, name) => new X509Certificate(readFileSync(join(dir, name)));

function generate() {
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'quic-'));
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, windowsHide: true, timeout: 15000 });
  try {
    if (process.platform === 'win32') {
      const user = run('whoami', []).toString().trim();
      run('icacls', [dir, '/inheritance:r', '/grant:r', user + ':(OI)(CI)F']);
    }
    writeFileSync(join(dir, 'openssl.cnf'), [
      '[req]', 'distinguished_name=dn', 'prompt=no', '[dn]', 'CN=localhost',
      '[root]', 'basicConstraints=critical,CA:TRUE,pathlen:0', 'keyUsage=critical,keyCertSign,cRLSign',
      'subjectKeyIdentifier=hash', '[leaf]', 'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature', 'extendedKeyUsage=serverAuth',
      'subjectAltName=DNS:localhost', 'subjectKeyIdentifier=hash', 'authorityKeyIdentifier=keyid',
    ].join('\n') + '\n');
    const openssl = process.env.OPENSSL_PATH || 'openssl';
    const req = ['req', '-config', 'openssl.cnf', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-sha256'];
    run(openssl, [...req, '-x509', '-days', '60', '-extensions', 'root', '-subj', '/CN=SecureGameLink Test CA',
      '-keyout', 'ca-key.pem', '-out', 'ca.pem']);
    run(openssl, [...req, '-keyout', 'server-key.pem', '-out', 'server.csr']);
    run(openssl, ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca-key.pem',
      '-CAcreateserial', '-days', '30', '-sha256', '-extfile', 'openssl.cnf', '-extensions', 'leaf', '-out', 'server.pem']);
    run(openssl, ['verify', '-CAfile', 'ca.pem', '-verify_hostname', 'localhost', '-purpose', 'sslserver', 'server.pem']);
    // S1 has no need to retain a CA signing key.
    for (const name of ['ca-key.pem', 'ca.srl', 'server.csr', 'openssl.cnf']) rmSync(join(dir, name), { force: true });
    renameSync(dir, target);
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

if (!existsSync(target)) generate();
const ca = readCert(target, 'ca.pem');
const server = readCert(target, 'server.pem');
if (!ca.ca || server.ca || !server.verify(ca.publicKey) || !server.checkHost('localhost')
    || !server.checkPrivateKey(createPrivateKey(readFileSync(join(target, 'server-key.pem'))))
    || [ca, server].some(c => Date.now() < Date.parse(c.validFrom) || Date.now() >= Date.parse(c.validTo))) {
  throw new Error('本地证书无效。请先移走 local-data/certs/quic 目录再重新生成。');
}
console.log('local-data/certs/quic 仅用于回环测试。未更改系统信任。');
console.log('CA SHA256', ca.fingerprint256);
console.log('localhost SHA256', server.fingerprint256, '有效期至', server.validTo);
