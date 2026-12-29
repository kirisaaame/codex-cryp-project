// Run the switch sequence and early cancellations, or reproduce the normal
// PID cancellation alone with --pid-only. Never retry a failed run.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLauncher } from '../../server/experiments/launcher.mjs';
import { roomShutdown } from '../room-shutdown.mjs';
import { check, checkStartup, released, safe } from './check.mjs';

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
  const lines = [];
  const early = createLauncher((key, line) => {
    activeAlias = key;
    lines.push(line);
    if (line.startsWith('room_pid=')) {
      controller.abort();
    }
  });
  try {
    await assert.rejects(early.start(scenario, { signal: controller.signal }), error => {
      if (error !== controller.signal.reason) throw error;
      return true;
    });
    const life = await lifecycle(activeAlias);
    await released(life);
    const stages = life.timeline.map(t => t.stage);
    check(life.alias === activeAlias && life.scenario === scenario && life.readiness.outcome === 'cancelled' &&
      !life.published && !life.forced && !life.interrupt_failure && !life.supervisorError &&
      life.elapsed_ms <= 3000 && stages.includes('startup_cancelled') && stages.includes('sent_interrupt') &&
      !stages.some(s => ['published', 'stop_timeout', 'signal_unconfirmed'].includes(s)), 'PID cancellation');
    if (process.platform === 'win32') {
      checkStartup(life);
      const socket = lines.find(line => line.startsWith('event=isolation '));
      if (socket) check(life.boundUdpPort === Number(/ udp_port=(\d+) /.exec(socket)?.[1]), 'PID socket');
      check(Boolean(life.boundUdpPort) === stages.includes('v4_bound'), 'partial bind evidence');
      if (stages.includes('startup_stopping')) {
        check(!lines.some(l => /^event=(room_ready|ready) /.test(l)) &&
          lines.at(-1) === 'event=stopped', 'continued startup after cancellation');
      } else check(socket && life.boundUdpPort, 'missing bind or early stop');
      if (lines.some(l => l.startsWith('event=room_init '))) {
        const rooms = Number(scenario !== 'normal');
        roomShutdown(lines, { initial: rooms, rooms, connections: 0, cache: 0 });
      }
      check(life.stopped && life.exit === 0 && life.room_exit === 0 &&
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
  checkStartup(result);
  check(timing.outcome === 'ready' && timing.last === 'ready' && timing.elapsed_ms <= timing.limit_ms &&
    ['spawn_ms', 'supervisor_entry_ms', 'supervisor_ms', 'init_ms', 'permit_ms', 'popen_ms',
      'room_entry_ms', 'signal_ms', 'first_line_ms']
      .every(key => Number.isSafeInteger(timing[key]) && timing[key] >= 0) &&
    timing.spawn_ms <= timing.supervisor_entry_ms && timing.supervisor_entry_ms <= timing.supervisor_ms &&
    timing.supervisor_ms <= timing.elapsed_ms && timing.room_entry_ms <= timing.signal_ms,
    'startup measurements');
  const names = result.timeline.map(r => r.stage);
  const runtime = ['runtime_build_start', 'runtime_ready'];
  if (process.platform === 'win32') runtime.unshift('signal_ready');
  else runtime.push('signal_ready');
  const phases = ['room_entered', ...runtime, 'config_start', 'fixture_start', 'fixture_read', 'config_ready',
    'bind_start', 'isolation_start', 'cert_load_start', 'key_load_start', 'isolation_ready',
    'v4_config_start', 'v4_bind_start', 'v4_bound', 'v6_config_start', 'v6_bind_start', 'v6_bound',
    'bound', 'interrupted'];
  const times = phases.map(name => result.room_ms?.[name === 'room_entered' ? 'entered' : name]);
  check(result.room_exit === 0 && run.udpPort === result.boundUdpPort &&
    phases.every((name, i) => names.includes(name) && (!i || names.indexOf(name) > names.indexOf(phases[i - 1]))) &&
    times.every((ms, i) => Number.isInteger(ms) && (!i || ms >= times[i - 1])), 'room startup and interrupt offsets');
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
    sequence: summary.map(s => s.alias),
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
  // A timeout before the PID must not reuse the previous switch's alias.
  // The launcher has already joined this child. Check even a partial bind.
  if (e.code === 'ROOM_READY_TIMEOUT' && /^B17-[0-9a-f]{20}$/.test(e.alias)) {
    const life = await lifecycle(e.alias);
    check(life.alias === e.alias && life.readiness.outcome === 'timeout', 'timeout alias');
    let rebound = false;
    try {
      await released(life);
      rebound = true;
    } finally {
      console.error(safe({ alias: e.alias, naturalTimeout: true, readiness: life.readiness,
        startup_ms: life.startup_ms, clockSkew: life.clockSkew, timeline: life.timeline,
        room_ms: life.room_ms, exit: life.exit, room_exit: life.room_exit, forced: life.forced,
        stop_ms: life.elapsed_ms, published: life.published, udpObserved: !!life.boundUdpPort, rebound }));
    }
  }
} finally { await owner.stop(); }
