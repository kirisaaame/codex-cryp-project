// Run the switch sequence and early cancellations, or reproduce the normal
// PID cancellation alone with --pid-only. Never retry a failed run.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLauncher } from '../../server/experiments/launcher.mjs';
import { roomShutdown } from '../room-shutdown.mjs';
import { check, released, safe } from './check.mjs';

const runs = new Map();
const cancel = new AbortController();
let interrupt = false;
let activeAlias;
const owner = createLauncher((alias, line) => {
  activeAlias = alias;
  if (!runs.has(alias)) runs.set(alias, []);
  runs.get(alias).push(line);
  if (interrupt && line.startsWith('event=ready ')) cancel.abort();
});
const lifecycle = async alias => JSON.parse(await readFile('artifacts/b17/' + alias + '/lifecycle.json', 'utf8'));
const summary = [];

// Cancel on the private PID line, before Node has seen room_config. On
// Windows this can reach the watcher before Rust has registered Ctrl+C.
async function cancelOnPid(scenario) {
  const controller = new AbortController();
  activeAlias = undefined;
  let udpPort;
  const early = createLauncher((key, line) => {
    activeAlias = key;
    if (line.startsWith('room_pid=')) {
      controller.abort();
    }
    if (line.startsWith('event=isolation ')) udpPort = Number(/ udp_port=(\d+) /.exec(line)?.[1]);
  });
  try {
    await assert.rejects(early.start(scenario, { signal: controller.signal }), error => {
      if (error !== controller.signal.reason) throw error;
      return true;
    });
    const life = await lifecycle(activeAlias);
    await released({ tcpPort: life.tcpPort, udpPort });
    const stages = life.timeline.map(t => t.stage);
    check(life.alias === activeAlias && life.scenario === scenario && life.readiness.outcome === 'cancelled' &&
      !life.published && !life.forced && !life.interrupt_failure && !life.supervisorError &&
      life.elapsed_ms <= 3000 && stages.includes('startup_cancelled') && stages.includes('sent_interrupt') &&
      !stages.some(s => ['published', 'stop_timeout', 'signal_unconfirmed'].includes(s)), 'PID cancellation');
    if (process.platform === 'win32') {
      check(udpPort && life.stopped && life.exit === 0 && life.room_exit === 0 &&
        stages.includes('signal_ready') && stages.indexOf('signal_ready') < stages.indexOf('sent_interrupt') &&
        life.room_ms?.interrupted >= life.room_ms?.signal_ready, 'interrupt before handler');
    }
    return activeAlias;
  } finally { await early.stop(); }
}

async function verify(run) {
  activeAlias = run.alias;
  const result = await run.closed;
  const timing = result.readiness;
  check(timing.outcome === 'ready' && timing.last === 'ready' && timing.elapsed_ms <= timing.limit_ms &&
    ['spawn_ms', 'supervisor_entry_ms', 'supervisor_ms', 'init_ms', 'permit_ms', 'popen_ms',
      'room_entry_ms', 'signal_ms', 'first_line_ms']
      .every(key => Number.isSafeInteger(timing[key]) && timing[key] >= 0) &&
    timing.spawn_ms <= timing.supervisor_entry_ms && timing.supervisor_entry_ms <= timing.supervisor_ms &&
    timing.supervisor_ms <= timing.elapsed_ms && timing.room_entry_ms <= timing.signal_ms,
    'startup measurements');
  const names = result.timeline.map(r => r.stage);
  const startup = process.platform === 'win32' ? ['signal_ready', 'runtime_ready'] : ['runtime_ready', 'signal_ready'];
  const phases = ['entered', ...startup, 'bind_start', 'bound', 'interrupted'];
  check(names.indexOf('room_entered') >= 0 && names.indexOf('room_entered') < names.indexOf(startup[0]) &&
    names.indexOf(startup[0]) < names.indexOf(startup[1]), 'signal and runtime order');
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

async function switches() {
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
  const cancelled = await lifecycle(activeAlias);
  check(!cancelled.published && cancelled.udpPort && !cancelled.forced && cancelled.stopped && cancelled.exit === 0 &&
    cancelled.timeline.some(t => t.stage === 'startup_cancelled'), 'startup cancellation');
  roomShutdown(runs.get(cancelled.alias), { initial: 1, rooms: 1, connections: 0, cache: 0 });
  await released(cancelled);
  return { cold: summary[0].alias, switched: summary.length - 1, cancelled: cancelled.alias,
    max_ready_ms: Math.max(...summary.map(s => s.elapsed_ms)), max_stop_ms: Math.max(...summary.map(s => s.stop_ms)),
    max_supervisor_ms: Math.max(...summary.map(s => s.supervisor_ms)),
    max_popen_ms: Math.max(...summary.map(s => s.popen_ms)),
    max_first_line_ms: Math.max(...summary.map(s => s.first_line_ms)) };
}

try {
  const pidOnly = process.argv.includes('--pid-only');
  const result = pidOnly ? {} : await switches();
  result.pidCancelled = await cancelOnPid('normal');
  if (!pidOnly) result.fixedPidCancelled = await cancelOnPid('duplicate_request');
  console.log(safe(result));
} catch (e) {
  console.error('Switch failed', e.message.match(/B17-[0-9a-f]{20}/)?.[0] ?? activeAlias ?? 'unknown', e.name);
  process.exitCode = 1;
} finally { await owner.stop(); }
