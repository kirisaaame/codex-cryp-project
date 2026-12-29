import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createLauncher, diagnostic } from '../../server/experiments/launcher.mjs';
import { confirmStart } from '../../server/experiments/confirm.mjs';
import { labCerts } from '../../prototypes/quic-echo/serve.mjs';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { revision } from '../s5/evidence.mjs';
import { check, released, safe, save } from './check.mjs';
import { roomShutdown } from '../room-shutdown.mjs';

const candidate = revision('.');
// The parent is a separate default-port game. A standalone suite has none.
const defaultRoomAlias = process.argv[2] ?? null;
check(defaultRoomAlias === null || /^B17-[a-f0-9]{20}$/.test(defaultRoomAlias), 'default room alias');
const records = new Map();
const observe = (alias, line) => {
  if (!records.has(alias)) records.set(alias, []);
  records.get(alias).push(line);
};
const control = createLauncher(observe);
const launcher = createLauncher(observe);
const results = [];
let stage = 'start';
const lifecycle = async alias => JSON.parse(await readFile('artifacts/b17/' + alias + '/lifecycle.json', 'utf8'));

async function finish(run, normal = true) {
  const result = await run.closed;
  check(result.expected === normal && result.alias === run.alias && result.published &&
    result.tcpPort === run.tcpPort && result.udpPort === run.udpPort && result.fingerprint === run.fingerprint,
    'lifecycle');
  await released(result);
  assert.deepEqual(await lifecycle(run.alias), result);
  return result;
}

async function startupFailure(fixture, reason) {
  stage = fixture;
  let alias;
  const probe = diagnostic(fixture, (key, line) => { alias = key; observe(key, line); });
  try { await assert.rejects(probe.start('normal'), /隔离启动|就绪前退出/); }
  finally { await probe.stop(); }
  const result = await lifecycle(alias);
  const lines = records.get(alias);
  check(result.readiness.outcome === 'failed' && result.readiness.last === reason &&
    result.exit === 1 && !result.published && !result.forced && !result.stopped && lines.length === 4 &&
    lines.at(-1) === 'event=startup_error reason=' + reason, 'startup class');
  await released(result);
  results.push({ alias, stage, reason, exit: 1 });
}

async function transitions() {
  stage = 'cancel';
  const before = records.size;
  await assert.rejects(launcher.start('normal', { signal: AbortSignal.abort() }), { name: 'AbortError' });
  check(records.size === before, 'cancel started a process');
  stage = 'switch';
  const ask = (switching, answer) => prompt => {
    check(prompt.includes('输入 yes 确认') && prompt.includes('中止并清理当前实验') === switching &&
      prompt.includes(switching ? '数值伪造' : '重复请求'), 'confirmation prompt');
    return answer;
  };
  check(!await confirmStart(launcher, 'duplicate_request', null, ask(false, 'no')) &&
    records.size === before, 'cancelled confirmation started a room');
  const previous = await confirmStart(launcher, 'duplicate_request', null, ask(false, 'yes'));
  check(!await confirmStart(launcher, 'forged_value', previous, ask(true, '')) &&
    records.size === before + 1 && !records.get(previous.alias).includes('event=stopped'), 'cancelled switch');
  const cancel = new AbortController();
  const next = await confirmStart(launcher, 'forged_value', previous, ask(true, 'yes'), cancel.signal);
  check(previous.run_id !== next.run_id && previous.instance !== next.instance &&
    previous.alias !== next.alias && records.get(previous.alias).at(-1) === 'event=stopped', 'switch');
  await finish(previous);
  cancel.abort();
  await Promise.all([launcher.stop(), launcher.stop()]);
  await finish(next);
  const idle = run => roomShutdown(records.get(run.alias), { initial: 1, rooms: 1, connections: 0, cache: 0 });
  results.push({ stage, alias: previous.alias, interrupted: next.alias, resources: [idle(previous), idle(next)],
    prompts: { cancelBeforeStart: true, confirmed: true, cancelKeptRoom: true, switchWarning: true } });
  stage = 'abnormal';
  const own = await launcher.start('normal');
  // PID is from the private supervisor pipe, before any browser can enter.
  process.kill(own.pid, 'SIGKILL');
  const failed = await finish(own, false);
  check(!failed.stopped && failed.exit !== 0, 'child death');
  results.push({ stage, alias: own.alias, exit: failed.exit });
  return next.run_id;
}

async function verify(browser) {
  // withFirefox selects the project browser cache before Playwright is imported.
  const { business } = await import('./business.mjs');
  const { certificate, game, offline, trustRoot } = await import('./page.mjs');
  const env = { candidate, platform: process.platform, node: process.versions.node, firefox: browser.version(), trustRoot };
  const instances = new Set();
  async function start(label, owner, scenario) {
    stage = label;
    const run = await owner.start(scenario);
    check(!instances.has(run.instance), 'reused instance');
    instances.add(run.instance);
    const lines = records.get(run.alias);
    const stop = async () => {
      await owner.stop();
      return finish(run);
    };
    async function record(data) {
      const info = await lifecycle(run.alias);
      check(info.expected, 'shutdown');
      await save(run.alias, { ...env, label, lifecycle: info, data });
      results.push({ stage: label, alias: run.alias, stop_ms: info.elapsed_ms });
      console.log(label, run.alias, 'stop_ms', info.elapsed_ms);
    }
    return { run, lines, stop, record };
  }
  const ordinary = await start('control', control, 'normal');
  const ongoing = await game(browser, ordinary.run);
  async function normal(label) {
    const x = await start(label, launcher, 'normal');
    const duel = await game(browser, x.run);
    await x.record(await duel.finish(x.lines, x.stop));
  }
  await normal('trusted');
  for (const name of ['cert_untrusted', 'cert_hostname', 'expired', 'future']) {
    const diag = ['expired', 'future'].includes(name);
    const owner = diag ? diagnostic(name, observe) : launcher;
    try {
      const x = await start(name, owner, diag ? 'normal' : name);
      await x.record(await certificate(browser, x.run, x.lines, x.stop));
    } finally { await owner.stop(); }
  }
  const down = await start('unreachable', launcher, 'normal');
  await down.record({ ...await offline(browser, down.run, down.stop),
    resources: roomShutdown(down.lines, { initial: 0, rooms: 0, connections: 0, cache: 0 }) });
  await normal('recovered');
  await startupFailure('corrupt', 'certificate_io');
  await startupFailure('mismatch', 'key_mismatch');
  const oldRun = await transitions();
  for (const [mode, scenario] of Object.entries({
    ordinary: 'normal', duplicate: 'duplicate_request', forged: 'forged_value', rules: 'forged_value',
  })) {
    const x = await start(mode, launcher, scenario);
    await x.record(await business(browser, x.run, x.lines, x.stop, oldRun, mode));
  }
  stage = 'control';
  await ordinary.record(await ongoing.finish(ordinary.lines, ordinary.stop));
  await saveSummary(ordinary.run.alias, env);
}

async function saveSummary(alias, env) {
  check(results.length === 16, 'steps');
  await writeFile('artifacts/b17/' + alias + '/suite.json',
    safe({ ...env, defaultRoomAlias, controlAlias: alias, results }), { flag: 'wx' });
  console.log('B17', alias, results.length, 'checks. Independent acceptance pending.');
}

try {
  await withFirefox(verify, { dir: labCerts });
} catch (error) {
  const detail = /^(S7: |B163: |S6 evidence: |Room evidence: )/.test(error.message) ? error.message : error.name;
  console.error('S7 failed', stage, error.code === 'ROOM_READY_TIMEOUT' ? error.code : detail,
    error.stack?.match(/tests[\\/]s[67][\\/][\w.-]+:\d+/g)?.slice(0, 4),
    error.message.match(/B17-[0-9a-f]{20}/)?.[0] ?? [...records.keys()].at(-1));
  process.exitCode = 1;
} finally { await Promise.all([control.stop(), launcher.stop()]); }
