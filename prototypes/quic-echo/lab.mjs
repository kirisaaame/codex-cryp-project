import { createInterface } from 'node:readline';
import { withFirefox } from './firefox.mjs';
import { createLauncher, scenarios } from './isolation.mjs';
import { labCerts } from './serve.mjs';

const evidence = {};
const launcher = createLauncher({ evidence });
const input = createInterface({ input: process.stdin, output: process.stdout });
const commands = input[Symbol.asyncIterator]();
const quit = () => {
  input.close();
  void launcher.stop();
};
input.once('SIGINT', quit);
input.once('close', () => { void launcher.stop(); });
process.once('SIGINT', quit);
process.once('SIGTERM', quit);

async function interactive(browser) {
  evidence.firefox = browser.version();
  let page;
  browser.once('disconnected', quit);
  console.log('隔离 QUIC 帧原型 · 仅验证连接与帧，不创建真实房间。');
  console.log('normal 正常对照，cert_untrusted 错误 CA，cert_hostname 错误 SAN。');
  console.log('duplicate_request 重复请求、forged_value 伪造数值目前仅分配独立场景。');
  console.log('启动或切换会中止本启动器的当前会话。输入 start 场景名 确认，例如 start normal。');
  console.log('输入 stop 停服，quit 退出。');
  for await (const line of commands) {
    const command = line.trim();
    if (command === 'quit' || input.closed) break;
    const scenario = command.startsWith('start ') ? command.slice(6) : '';
    if (command !== 'stop' && !scenarios.includes(scenario)) {
      console.error('请输入 start 和上述场景名，或输入 stop / quit。');
      continue;
    }
    const old = page;
    page = undefined;
    await Promise.all([old?.close(), launcher.stop()]);
    if (input.closed) break;
    if (command === 'stop') {
      console.log('实验已停止。');
      continue;
    }
    try {
      const run = await launcher.start(scenario);
      const current = await browser.newPage();
      page = current;
      current.once('close', () => {
        if (page === current) {
          page = undefined;
          void launcher.stop();
        }
      });
      run.closed.then(async result => {
        if (result.evidence.coverage === 'incomplete') {
          console.error('本轮证据不完整', run.run_id, result.evidence.gaps.join(', '));
        } else {
          console.log('本轮证据索引', 'artifacts/quic/' + run.run_id + '/index.json');
        }
        if (!result.expected && current === page) {
          console.error('实验进程异常退出，服务已回收。');
          await current.close();
        }
      }).catch(quit);
      await current.goto(run.origin + '/frames', { timeout: 6000 });
      console.log('实验已就绪', run.scenario, run.run_id, run.origin + '/frames', run.endpoint);
    } catch (error) {
      await Promise.all([page?.close(), launcher.stop()]);
      if (!input.closed) console.error('启动失败', error.message);
    }
  }
}

try {
  await withFirefox(interactive, { headless: process.argv.includes('--headless'), dir: labCerts });
} finally {
  input.close();
  await launcher.stop();
}
