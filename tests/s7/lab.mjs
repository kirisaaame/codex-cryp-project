// Drive the actual terminal UI, never a browser-accessible management API.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { check, released } from './check.mjs';

const child = spawn(process.execPath, ['server/experiments/lab.mjs', '--headless'],
  { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
const closed = once(child, 'close');
const timer = setTimeout(() => child.stdin.end(), 45000);
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let error = false;
child.stderr.on('data', () => { error = true; });
async function receive(expected) {
  const { value } = await lines.next();
  check(value?.includes(expected), 'console ' + expected);
  return value;
}
async function command(name, answer, switching) {
  await receive('输入 start');
  child.stdin.write('start ' + name + '\n');
  const prompt = await receive('输入 yes 确认');
  check(prompt.includes('中止并清理当前实验') === switching, 'switch warning');
  child.stdin.write(answer + '\n');
  if (answer !== 'yes') return receive('已取消');
  const result = await receive('页面已打开 ' + name);
  const alias = result.match(/B17-[0-9a-f]{20}$/)?.[0];
  check(alias, 'console alias');
  return alias;
}
try {
  await command('normal', 'no', false);
  const first = await command('normal', 'yes', false);
  await command('cert_hostname', 'cancel', true);
  const second = await command('duplicate_request', 'yes', true);
  await receive('输入 start');
  child.stdin.write('quit\n');
  check((await closed)[0] === 0 && !error && first !== second, 'console cleanup');
  for (const alias of [first, second]) {
    const life = JSON.parse(await readFile('artifacts/b17/' + alias + '/lifecycle.json'));
    check(life.alias === alias && life.expected, 'room cleanup');
    await released(life);
  }
  console.log('S7 console cancel/start/cancel switch/switch/quit', first, second);
} finally {
  child.stdin.end();
  clearTimeout(timer);
}
