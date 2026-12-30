import { createInterface } from 'node:readline';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { labCerts } from '../../prototypes/quic-echo/serve.mjs';
import { scenarios } from '../../prototypes/quic-echo/isolation.mjs';
import { createLauncher } from './launcher.mjs';
import { confirmStart } from './confirm.mjs';

const owner = createLauncher();
const input = createInterface({ input: process.stdin, output: process.stdout });
const commands = input[Symbol.asyncIterator]();
const quit = new AbortController();
function close() {
  quit.abort();
  input.close();
}
input.once('close', () => quit.abort());
for (const source of [input, process]) source.once('SIGINT', close);
process.once('SIGTERM', close);

async function read(prompt) {
  console.log(prompt);
  const next = await commands.next();
  return next.done ? 'quit' : next.value.trim();
}

async function interactive(browser) {
  browser.once('disconnected', close);
  let current;
  const choices = '输入 start 场景名、stop 或 quit。可选场景为 ' + scenarios.join('、');
  while (!quit.signal.aborted) {
    const command = await read(choices);
    if (command === 'quit') break;
    if (command === 'stop') {
      await owner.stop();
      current = undefined;
      continue;
    }
    const scenario = /^start ([a-z_]+)$/.exec(command)?.[1];
    if (!scenarios.includes(scenario)) continue;
    try {
      const run = await confirmStart(owner, scenario, current, read, quit.signal);
      if (!run) { console.log('已取消，未启动新实验。'); continue; }
      current = run;
      const context = await browser.newContext();
      const cleanup = async () => {
        if (current === run) current = undefined;
        await context.close().catch(() => {});
      };
      run.closed.then(cleanup, cleanup);
      const windows = run.experiment.room_id ? 2 : 1;
      for (let i = 0; i < windows; i++) {
        const page = await context.newPage();
        page.on('close', () => {
          if (current === run && !context.pages().length) void owner.stop();
        });
        await page.goto(run.origin, { timeout: 10000 });
      }
      console.log('页面已打开', scenario, run.alias);
    } catch (error) {
      await owner.stop();
      if (!quit.signal.aborted) console.error(error.code === 'ROOM_READY_TIMEOUT'
        ? '服务未按时就绪，未发布页面，证书原因未判定。' : '启动或打开页面失败，实验已停止。',
      error.message.match(/B17-[a-f0-9]{20}/)?.[0] ?? '');
    }
  }
  await owner.stop();
}

try {
  await withFirefox(interactive, { headless: process.argv.includes('--headless'), dir: labCerts });
} finally {
  close();
  await owner.stop();
}
