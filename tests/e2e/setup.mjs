import { createApp } from '../../server/index.mjs';

// In-process ownership avoids shell process-tree termination on Windows.
export default async function setup() {
  if (process.env.SGL_E2E_REUSE === '1') {
    const response = await fetch('http://127.0.0.1:3000/api/health');
    if (!response.ok || (await response.json()).protocol !== 'web-demo/1') throw new Error('现有服务不是 SecureGameLink Web Demo。');
    return;
  }
  let app;
  try { app = await createApp({ port: 3000 }); }
  catch (error) { if (error.code === 'EADDRINUSE') throw new Error('3000 端口已占用。先停止手动运行的服务，或设置 SGL_E2E_REUSE=1 显式复用本项目服务。'); throw error; }
  return async () => { await app.close(); };
}
