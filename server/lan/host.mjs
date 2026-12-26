import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../index.mjs';
import { addresses, selectAddress } from './access.mjs';
import { createIdentity } from './identity.mjs';

export async function serveLan(ip, port = 3443, options = {}) {
  const { address } = selectAddress(ip);
  const { ca, tlsConfig } = createIdentity(address);
  const token = randomBytes(32).toString('hex');
  const app = await createApp({ ...options, port, tlsConfig, lan: { address, token } });
  return { app, invitation: { version: 1, url: app.url, ca, token } };
}

async function main() {
  const [ip, value, extra] = process.argv.slice(2);
  if (ip === '--list') {
    const choices = addresses();
    for (const { name, address } of choices) console.log(address, name);
    if (!choices.length) console.log('没有可用的局域网地址。');
    return;
  }
  const port = Number(value ?? 3443);
  if (extra || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('用法 npm run lan -- <本机局域网 IPv4> [端口 1024–65535]');
  }
  const { app, invitation } = await serveLan(ip, port, { auditPath: 'artifacts/logs/lan-' + Date.now() + '.jsonl' });
  const file = resolve('local-data/lan/sgl-lan.json');
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(invitation), { mode: 0o600 });
    console.log('SecureGameLink 局域网 HTTPS / WSS', app.url);
    console.log('本机另开终端运行 npm run lan:open。请私发本次邀请文件给队友：\n' + file);
    console.log('队友运行 npm run lan:open -- "邀请文件路径"。双方在专用窗口内进入同一房间。');
    console.log('按 Ctrl+C 停服。重启后需重新发送邀请文件。');
  } catch (err) {
    await app.close(); throw err;
  }
  const stop = async () => { await app.close(); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(err => {
    console.error(err.code === 'EADDRINUSE' ? '端口已占用，请在 IP 后指定其他端口。' : err.message);
    process.exitCode = 1;
  });
}
