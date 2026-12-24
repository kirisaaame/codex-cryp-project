import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateIP } from './access.mjs';

// A new issuer signs exactly one IP identity. Neither private key enters the invitation.
export function createIdentity(address) {
  if (!privateIP(address)) throw new Error('请选择局域网 IPv4 地址。');
  const dir = mkdtempSync(join(tmpdir(), 'sgl-lan-'));
  try {
    const run = (...args) => execFileSync(process.env.OPENSSL_PATH || 'openssl', args,
      { cwd: dir, timeout: 15000, windowsHide: true, stdio: 'pipe' });
    const config = [
      '[req]', 'distinguished_name=dn', 'prompt=no', '[dn]', 'CN=SecureGameLink LAN',
      '[root]', 'basicConstraints=critical,CA:TRUE,pathlen:0', 'keyUsage=critical,keyCertSign,cRLSign',
      'subjectKeyIdentifier=hash',
      '[server]', 'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=serverAuth', 'subjectKeyIdentifier=hash', 'authorityKeyIdentifier=keyid',
      'subjectAltName=IP:' + address,
    ].join('\n') + '\n';
    writeFileSync(join(dir, 'lan.cnf'), config, { flag: 'wx' });
    const request = ['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
      '-config', 'lan.cnf', '-sha256'];
    run(...request, '-x509', '-days', '2', '-extensions', 'root', '-keyout', 'root.key', '-out', 'root.pem');
    run(...request, '-new', '-subj', '/CN=' + address, '-keyout', 'server.key', '-out', 'server.csr');
    run('x509', '-req', '-in', 'server.csr', '-CA', 'root.pem', '-CAkey', 'root.key',
      '-set_serial', '0x' + randomBytes(16).toString('hex'), '-sha256', '-days', '1',
      '-extfile', 'lan.cnf', '-extensions', 'server', '-out', 'server.pem');
    run('verify', '-CAfile', 'root.pem', '-purpose', 'sslserver', '-verify_ip', address, 'server.pem');
    return {
      ca: readFileSync(join(dir, 'root.pem'), 'utf8'),
      tlsConfig: { cert: readFileSync(join(dir, 'server.pem')), key: readFileSync(join(dir, 'server.key')) },
    };
  } catch (err) {
    throw new Error('生成局域网证书失败，请检查 OpenSSL 或 OPENSSL_PATH。' + (err.code === 'ENOENT' ? '找不到可执行文件。' : ''));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
