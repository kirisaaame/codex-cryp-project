import { execFileSync } from 'node:child_process';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const parent = fileURLToPath(new URL('../../local-data/certs/', import.meta.url));
const lab = process.argv.includes('--s2');
const target = join(parent, lab ? 'quic-s2' : 'quic');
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
      'subjectKeyIdentifier=hash', 'authorityKeyIdentifier=keyid',
    ].join('\n') + '\n');
    const openssl = process.env.OPENSSL_PATH || 'openssl';
    const req = ['req', '-config', 'openssl.cnf', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-sha256'];
    for (const root of lab ? ['trusted', 'untrusted'] : ['trusted']) {
      const base = lab ? root + '/' : '';
      if (lab) mkdirSync(join(dir, root));
      const ca = base + 'ca.pem';
      run(openssl, [...req, '-x509', '-days', '60', '-extensions', 'root', '-subj', '/CN=SecureGameLink ' + root,
        '-keyout', 'ca-key.pem', '-out', ca]);
      for (const wrong of lab && root === 'trusted' ? [false, true] : [false]) {
        const host = wrong ? 'invalid.local' : 'localhost';
        const leaf = wrong ? 'hostname/' : base;
        if (wrong) mkdirSync(join(dir, 'hostname'));
        writeFileSync(join(dir, 'leaf.cnf'), readFileSync(join(dir, 'openssl.cnf'), 'utf8') + 'subjectAltName=DNS:' + host + '\n');
        run(openssl, [...req, '-subj', '/CN=' + host, '-keyout', leaf + 'server-key.pem', '-out', 'server.csr']);
        run(openssl, ['x509', '-req', '-in', 'server.csr', '-CA', ca, '-CAkey', 'ca-key.pem',
          '-CAserial', 'ca.srl', '-CAcreateserial', '-days', '30', '-sha256', '-extfile', 'leaf.cnf', '-extensions', 'leaf', '-out', leaf + 'server.pem']);
        run(openssl, ['verify', '-CAfile', ca, '-verify_hostname', host, '-purpose', 'sslserver', leaf + 'server.pem']);
      }
      rmSync(join(dir, 'ca-key.pem'));
    }
    for (const name of ['ca.srl', 'server.csr', 'openssl.cnf', 'leaf.cnf']) rmSync(join(dir, name), { force: true });
    renameSync(dir, target);
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

if (!existsSync(target)) generate();
const trusted = readCert(lab ? join(target, 'trusted') : target, 'ca.pem');
for (const kind of lab ? ['trusted', 'hostname', 'untrusted'] : ['trusted']) {
  const dir = lab ? join(target, kind) : target;
  const ca = kind === 'untrusted' ? readCert(dir, 'ca.pem') : trusted;
  const server = readCert(dir, 'server.pem');
  if (!ca.ca || server.ca || !server.verify(ca.publicKey)
      || server.verify(trusted.publicKey) !== (kind !== 'untrusted')
      || Boolean(server.checkHost('localhost')) !== (kind !== 'hostname')
      || (kind === 'hostname' && !server.checkHost('invalid.local'))
      || !server.checkPrivateKey(createPrivateKey(readFileSync(join(dir, 'server-key.pem'))))
      || [ca, server].some(c => Date.now() < Date.parse(c.validFrom) || Date.now() >= Date.parse(c.validTo))) {
    throw new Error('本地证书无效。请先移走 ' + target + ' 再重新生成。');
  }
  console.log(kind, 'CA SHA256', ca.fingerprint256);
  console.log(kind, 'leaf SHA256', server.fingerprint256, '有效期至', server.validTo);
}
console.log('仅用于回环测试。未更改系统信任。');
