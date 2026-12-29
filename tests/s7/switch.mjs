// One cold start, uninterrupted switches in both directions, then a cancelled
// launch. Never retry or mask a failed run. All files contain aliases only.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLauncher } from '../../server/experiments/launcher.mjs';
import { roomShutdown } from '../room-shutdown.mjs';
import { check, released, safe } from './check.mjs';

const runs = new Map();
const cancel = new AbortController();
let interrupt = false;
const owner = createLauncher((alias, line) => {
  if (!runs.has(alias)) runs.set(alias, []);
  runs.get(alias).push(line);
  if (interrupt && line.startsWith('event=ready ')) cancel.abort();
});
const lifecycle = async alias => JSON.parse(await readFile('artifacts/b17/' + alias + '/lifecycle.json', 'utf8'));
const summary = [];

// Cancel on the private PID line, before Node has seen room_config. On
// Windows this can reach the watcher before Rust has registered Ctrl+C.
async function cancelOnPid() {
  const controller = new AbortController();
  let alias, udpPort;
  const early = createLauncher((key, line) => {
    if (line.startsWith('room_pid=')) {
      alias = key;
      controller.abort();
    }
    if (line.startsWith('event=isolation ')) udpPort = Number(/ udp_port=(\d+) /.exec(line)?.[1]);
  });
  try {
    await assert.rejects(early.start('normal', { signal: controller.signal }), { name: 'AbortError' });
    const life = await lifecycle(alias);
    check(!life.published && !life.forced && !life.interrupt_failure && !life.supervisorError &&
      life.elapsed_ms <= 3000 && life.timeline.some(t => t.stage === 'sent_interrupt'), 'PID cancellation');
    if (process.platform === 'win32') {
      check(udpPort && life.stopped && life.exit === 0 && life.room_exit === 0 &&
        life.room_ms?.interrupted >= life.room_ms?.signal_ready, 'interrupt before handler');
    }
    await released({ tcpPort: life.tcpPort, udpPort });
    return alias;
  } finally { await early.stop(); }
}

async function verify(run) {
  const result = await run.closed;
  const timing = result.readiness;
  check(timing.outcome === 'ready' && timing.last === 'ready' && timing.elapsed_ms <= timing.limit_ms &&
    ['spawn_ms', 'supervisor_ms', 'init_ms', 'permit_ms', 'popen_ms', 'first_line_ms']
      .every(key => Number.isSafeInteger(timing[key]) && timing[key] >= 0) &&
    timing.spawn_ms <= timing.supervisor_ms && timing.supervisor_ms <= timing.elapsed_ms,
    'startup measurements');
  const names = result.timeline.map(r => r.stage);
  const phases = ['entered', 'signal_ready', 'bind_start', 'bound', 'interrupted'];
  check(result.room_exit === 0 && phases.every((name, i) =>
    Number.isInteger(result.room_ms?.[name]) && (!i || result.room_ms[name] >= result.room_ms[phases[i - 1]])),
    'room startup and interrupt offsets');
  check(result.expected && !result.supervisorError && result.exit === 0 && !result.forced &&
    ['spawn', 'spawn_returned', 'supervisor_prepared', 'supervisor_ready', 'room_spawned',
      'room_ready', 'ready', 'published', 'stop_requested', 'stdin_end', 'stopped', 'supervisor_exit',
      'cleanup_done'].every((name, i, all) => names.filter(s => s === name).length === 1 &&
        (!i || names.indexOf(name) > names.indexOf(all[i - 1]))), 'transition order');
  assert.deepEqual(result, await lifecycle(run.alias));
  roomShutdown(runs.get(run.alias), { initial: 1, rooms: 1, connections: 0, cache: 0 });
  await released(run);
  summary.push({ alias: run.alias, ...timing, stop_ms: result.elapsed_ms });
}

try {
  let previous;
  for (let i = 0; i < 12; i++) {
    const current = await owner.start(i % 2 ? 'forged_value' : 'duplicate_request');
    if (previous) {
      check(previous.instance !== current.instance && previous.run_id !== current.run_id, 'reused identity');
      await verify(previous);
    }
    previous = current;
  }
  await owner.stop();
  await verify(previous);
  interrupt = true;
  await assert.rejects(owner.start('duplicate_request', { signal: cancel.signal }), { name: 'AbortError' });
  const cancelled = await lifecycle([...runs.keys()].at(-1));
  check(!cancelled.published && cancelled.udpPort && !cancelled.forced && cancelled.stopped && cancelled.exit === 0 &&
    cancelled.timeline.some(t => t.stage === 'startup_cancelled'), 'startup cancellation');
  roomShutdown(runs.get(cancelled.alias), { initial: 1, rooms: 1, connections: 0, cache: 0 });
  await released(cancelled);
  const pidCancelled = await cancelOnPid();
  console.log(safe({ cold: summary[0].alias, switched: summary.length - 1, cancelled: cancelled.alias, pidCancelled,
    max_ready_ms: Math.max(...summary.map(s => s.elapsed_ms)), max_stop_ms: Math.max(...summary.map(s => s.stop_ms)),
    max_supervisor_ms: Math.max(...summary.map(s => s.supervisor_ms)),
    max_popen_ms: Math.max(...summary.map(s => s.popen_ms)),
    max_first_line_ms: Math.max(...summary.map(s => s.first_line_ms)) }));
} catch (e) {
  console.error('Switch failed', e.message.match(/B17-[0-9a-f]{20}/)?.[0] ?? [...runs.keys()].at(-1), e.name);
  process.exitCode = 1;
} finally { await owner.stop(); }
