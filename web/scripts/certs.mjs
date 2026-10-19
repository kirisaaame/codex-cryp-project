import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { generateCertificate } from '../server/tls-lab.mjs';
const directory = resolve('local-data', 'certs');
await mkdir(directory, { recursive: true });
generateCertificate(directory, 'localhost', 'localhost');
console.log('本地 HTTPS 测试证书已生成到 local-data/certs（私钥不入库）。');
console.log('需在本机浏览器/操作系统显式信任公共证书后使用 HTTPS；应用不跳过证书验证。');
