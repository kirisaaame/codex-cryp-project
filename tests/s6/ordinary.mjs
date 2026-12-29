import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { supervisorReader } from '../../server/experiments/supervisor.mjs';
import { released, safe } from '../s7/check.mjs';
import { startRoom } from './room-process.mjs';

// The observer can collect late events but cannot accept a room. Only
// startRoom's original gate validates the sequence and confirms readiness.
export async function ordinaryRoom(cwd, records, { seen, spawnRoom = spawn, timeoutMs = 8000 } = {}) {
  const windows = process.platform === 'win32';
  const generation = records.length + 1;
  const readiness = { limit_ms: timeoutMs, last: 'spawn' };
  const report = { generation, readiness, startup_ms: {}, timeline: [], forced: false, stopped: false };
  records.push(report);
  const start = performance.now();
  const elapsed = () => Math.ceil(performance.now() - start);
  const mark = stage => report.timeline.push({ stage, ms: elapsed() });
  let stopStarted;
  function launch(command, args, options) {
    const origin = Date.now();
    const env = options.env;
    delete env.SGL_QUIC_ISOLATION;
    if (windows) {
      env.SGL_S6_STARTUP_TRACE = '1';
      env.SGL_SPAWN_MS = String(origin);
      options.stdio[2] = 'pipe';
    }
    if (generation === 2) env.SGL_SESSION_DIAGNOSTICS = '1';
    else delete env.SGL_SESSION_DIAGNOSTICS;
    const child = spawnRoom(command, args, options);
    readiness.spawn_ms = elapsed();
    mark('spawn_returned');
    function received(key) {
      const t = report.startup_ms;
      if (t[key] !== undefined) return;
      t[key] = Date.now() - origin;
      if (Math.abs(t[key] - elapsed()) > 20) report.clockSkew = true;
    }
    // The ordinary supervisor starts directly. Never write an S7 permit.
    if (windows && child.stderr) createInterface({ input: child.stderr }).on('line',
      supervisorReader(report, mark, elapsed, () => {}, received));
    createInterface({ input: child.stdout }).on('line', line => {
      const pid = /^room_pid=\d+$/.test(line);
      const stage = pid ? 'room_spawned' :
        /^event=(room_config|room_init|room_listen|room_ready|instance|policy|ready|startup_error|stopped|forced)\b/.exec(line)?.[1];
      if (!stage) return;
      received(pid ? 'pid_received' : 'stdout_received');
      if (stage === 'ready') received('ready_received');
      mark(stage);
      if (stage === 'stopped' || stage === 'forced') report[stage] = true;
      else if (!readiness.outcome && stopStarted === undefined && elapsed() < timeoutMs) readiness.last = stage;
    });
    child.once('close', code => {
      report.exit = code;
      if (!windows) report.room_exit = code;
      if (windows && child.killed) report.forced = true;
      mark('close');
    });
    return child;
  }

  async function cleanup() {
    if (stopStarted !== undefined) report.stop_ms = elapsed() - stopStarted;
    try {
      await released({ udpPort: 4433 });
      report.udp_rebound = true;
    } catch {
      report.udp_rebound = false;
    }
  }
  let room;
  try {
    room = await startRoom(cwd, { seen, timeoutMs, spawnRoom: launch });
  } catch (error) {
    readiness.outcome = error.code === 'ROOM_READY_TIMEOUT' ? 'timeout' : 'failed';
    readiness.elapsed_ms = error.elapsed_ms ?? elapsed();
    report.stop_ms = error.stop_ms;
    report.cleanup_failed = !!error.cleanupFailed;
    await cleanup();
    throw error;
  }
  readiness.outcome = 'ready';
  readiness.elapsed_ms = elapsed();
  mark('confirmed');
  let stopping;
  async function stop() {
    stopStarted = elapsed();
    mark('stop_requested');
    try {
      return await room.stop();
    } catch (error) {
      report.cleanup_failed = true;
      throw error;
    } finally {
      await cleanup();
    }
  }
  return { ...room, stop: () => stopping ??= stop() };
}

// This separate file also survives failures before the first game. The
// successful browser report must never be manufactured on that path.
export async function saveStartup(directory, evidence) {
  // A foreign listener is not a leak from this run.
  if (!evidence.listenFailure) {
    try {
      await released({ tcpPort: 3000 });
      evidence.tcp_rebound = true;
    } catch {
      evidence.tcp_rebound = false;
    }
  }
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'startup.json'), safe(evidence), { flag: 'wx' });
  return evidence.tcp_rebound !== false && evidence.rooms.every(r => r.udp_rebound);
}
