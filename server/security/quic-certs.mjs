import { execFileSync } from 'node:child_process';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const labDirectory = 'quic-s2-v2';
const brokenPem = '-----BEGIN CERTIFICATE-----\n!\n-----END CERTIFICATE-----\n';
const readCert = (dir, name) => new X509Certificate(readFileSync(join(dir, name)));

function generate(parent, target, lab, report) {
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'quic-'));
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, windowsHide: true, timeout: 15000 });
  try {
    if (process.platform === 'win32') {
      const user = run('whoami', []).toString().trim();
      run('icacls', [dir, '/inheritance:r', '/grant:r', user + ':(OI)(CI)F']);
    }
    const config = [
      '[req]', 'distinguished_name=dn', 'prompt=no', '[dn]', 'CN=localhost',
      '[root]', 'basicConstraints=critical,CA:TRUE,pathlen:0', 'keyUsage=critical,keyCertSign,cRLSign',
      'subjectKeyIdentifier=hash', '[leaf]', 'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature', 'extendedKeyUsage=serverAuth',
      'subjectKeyIdentifier=hash', 'authorityKeyIdentifier=keyid',
    ].join('\n') + '\n';
    writeFileSync(join(dir, 'openssl.cnf'), config);
    const openssl = process.env.OPENSSL_PATH || 'openssl';
    const req = ['req', '-config', 'openssl.cnf', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-sha256'];
    // OpenSSL 3.0 supports explicit UTC bounds via ca. Keep its database temporary.
    if (lab) {
      mkdirSync(join(dir, 'db'));
      writeFileSync(join(dir, 'db/index'), '');
      writeFileSync(join(dir, 'db/serial'), '1000\n');
    }
    const now = Date.now();
    const date = days => new Date(now + days * 86400000).toISOString().slice(0, 19).replace(/\D/g, '') + 'Z';
    for (const root of lab ? ['trusted', 'untrusted'] : ['trusted']) {
      const base = lab ? root + '/' : '';
      if (lab) mkdirSync(join(dir, root));
      const ca = base + 'ca.pem';
      run(openssl, [...req, '-x509', '-days', '60', '-extensions', 'root', '-subj', '/CN=SecureGameLink ' + root,
        '-keyout', 'ca-key.pem', '-out', ca]);
      const kinds = lab && root === 'trusted' ? [root, 'hostname', 'expired', 'future'] : [root];
      for (const kind of kinds) {
        const host = kind === 'hostname' ? 'invalid.local' : 'localhost';
        const leaf = lab ? kind + '/' : '';
        if (kind !== root) mkdirSync(join(dir, kind));
        const extensions = config + 'subjectAltName=DNS:' + host + '\n';
        run(openssl, [...req, '-subj', '/CN=' + host, '-keyout', leaf + 'server-key.pem', '-out', 'server.csr']);
        if (kind === 'expired' || kind === 'future') {
          const [from, to] = kind === 'expired' ? [-31, -1] : [31, 59];
          writeFileSync(join(dir, 'leaf.cnf'), extensions + [
            '[ca]', 'default_ca=lab', '[lab]', 'database=db/index', 'serial=db/serial', 'new_certs_dir=db',
            'unique_subject=no', 'policy=subject', 'default_md=sha256', '[subject]', 'commonName=supplied',
          ].join('\n') + '\n');
          run(openssl, ['ca', '-batch', '-notext', '-config', 'leaf.cnf', '-extensions', 'leaf',
            '-cert', ca, '-keyfile', 'ca-key.pem', '-startdate', date(from), '-enddate', date(to),
            '-in', 'server.csr', '-out', leaf + 'server.pem']);
          continue;
        }
        writeFileSync(join(dir, 'leaf.cnf'), extensions);
        run(openssl, ['x509', '-req', '-in', 'server.csr', '-CA', ca, '-CAkey', 'ca-key.pem',
          '-CAserial', 'ca.srl', '-CAcreateserial', '-days', '30', '-sha256', '-extfile', 'leaf.cnf', '-extensions', 'leaf', '-out', leaf + 'server.pem']);
        run(openssl, ['verify', '-CAfile', ca, '-verify_hostname', host, '-purpose', 'sslserver', leaf + 'server.pem']);
      }
      rmSync(join(dir, 'ca-key.pem'));
    }
    if (lab) {
      rmSync(join(dir, 'db'), { recursive: true });
      for (const kind of ['corrupt', 'mismatch']) {
        mkdirSync(join(dir, kind));
        run(openssl, ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', kind + '/server-key.pem']);
      }
      writeFileSync(join(dir, 'corrupt/server.pem'), brokenPem);
      copyFileSync(join(dir, 'trusted/server.pem'), join(dir, 'mismatch/server.pem'));
    }
    for (const name of ['ca.srl', 'server.csr', 'openssl.cnf', 'leaf.cnf']) rmSync(join(dir, name), { force: true });
    check(dir, lab, report);
    renameSync(dir, target);
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

function check(target, lab, report = () => {}) {
  const trusted = readCert(lab ? join(target, 'trusted') : target, 'ca.pem');
  const now = Date.now();
  const kinds = lab ? ['trusted', 'hostname', 'untrusted', 'expired', 'future', 'corrupt', 'mismatch'] : ['trusted'];
  for (const kind of kinds) {
    const dir = lab ? join(target, kind) : target;
    const key = createPrivateKey(readFileSync(join(dir, 'server-key.pem')));
    if (kind === 'corrupt') {
      if (readFileSync(join(dir, 'server.pem'), 'utf8') !== brokenPem) throw new Error('corrupt 样例不符');
      report(kind, '预期损坏的 PEM');
      continue;
    }
    const ca = kind === 'untrusted' ? readCert(dir, 'ca.pem') : trusted;
    const server = readCert(dir, 'server.pem');
    if (!ca.ca || server.ca || !server.verify(ca.publicKey)
        || server.verify(trusted.publicKey) !== (kind !== 'untrusted')
        || server.subjectAltName !== (kind === 'hostname' ? 'DNS:invalid.local' : 'DNS:localhost')
        || server.checkPrivateKey(key) !== (kind !== 'mismatch')
        || now < Date.parse(ca.validFrom) || now >= Date.parse(ca.validTo)
        || (now < Date.parse(server.validFrom)) !== (kind === 'future')
        || (now >= Date.parse(server.validTo)) !== (kind === 'expired')) {
      throw new Error(kind + ' 本地证书条件不符。请先移走 ' + target + ' 再重新生成。');
    }
    report(kind, 'CA SHA256', ca.fingerprint256);
    report(kind, 'leaf SHA256', server.fingerprint256, '有效期至', server.validTo);
  }
}

export function prepareCertificates(parent, lab, report) {
  const target = join(parent, lab ? labDirectory : 'quic');
  if (existsSync(target)) check(target, lab, report);
  else generate(parent, target, lab, report);
  return target;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const parent = fileURLToPath(new URL('../../local-data/certs/', import.meta.url));
  prepareCertificates(parent, process.argv.includes('--s2'), console.log);
  console.log('仅用于回环测试。未更改系统信任。');
}
