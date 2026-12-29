import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startup } from '../../prototypes/quic-echo/startup.mjs';

// Never print raw child output. Only fixed shutdown event names and numeric
// stream totals may leave the test runner.
const tailEvent = /(?:^| )event=(room_shutdown|room_reclaimed|drained|endpoint_idle|chat_transport|closed|stopped|forced|error|timeout|fin|disconnected|udp)(?: |$)/;
const counts = /^event=chat_transport accepted=\d+ completed=\d+ discarded=\d+ peak=\d+ full=\d+ records=\d+ record_peak=\d+ record_callbacks=\d+$/;

export async function startRoom(cwd, { seen, spawnRoom = spawn, timeoutMs = 8000 } = {}) {
  const windows = process.platform === 'win32';
  const helper = fileURLToPath(new URL('./ctrl_c.py', import.meta.url));
  const env = { ...process.env };
  delete env.SSLKEYLOGFILE;
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const child = spawnRoom(windows ? 'python' : join(cwd, 'target/debug/sgl-room'), windows ? ['-u', helper] : [],
    { cwd, windowsHide: true, env, stdio: ['pipe', 'pipe', windows ? 'pipe' : 'ignore'] });
  const supervisor = [];
  if (child.stderr) createInterface({ input: child.stderr }).on('line', line => {
    const kind = /^supervisor=(sent_interrupt|stop_timeout|interrupt_failed|child_exit)$/.exec(line)?.[1];
    if (kind) supervisor.push(kind);
  });
  const gate = startup({ udp: 4433, seen });
  const lines = [], ready = Promise.withResolvers();
  const timeout = () => Object.assign(new Error('room timeout'), {
    code: 'ROOM_READY_TIMEOUT', elapsed_ms: Math.ceil(elapsed()),
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', ready.reject);
  child.stdin.on('error', ready.reject);
  closed.then(() => ready.reject(new Error('room startup exit')));
  let started = false;
  createInterface({ input: child.stdout }).on('line', line => {
    lines.push(line);
    if (started) return;
    if (elapsed() >= timeoutMs) return ready.reject(timeout());
    try {
      // Drain any queued duplicate, fault or stop before exposing the room.
      if (gate.observe(line)) setImmediate(ready.resolve);
    } catch (error) { ready.reject(error); }
  });
  let stopping;
  async function stop() {
    if (windows) child.stdin.end('stop\n');
    else child.kill('SIGINT');
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; child.kill(); }, 9000);
    try {
      const code = await closed;
      const shutdown = {
        code, signal: child.signalCode ?? null, timedOut,
        forced: lines.includes('event=forced'), supervisor,
        tail: lines.slice(-6).map(line => tailEvent.exec(line)?.[1] ?? 'other'),
      };
      if (process.env.SGL_CHAT_COUNTS === '1') {
        for (const line of lines) if (counts.test(line)) console.log(line);
      }
      if (code !== 0 || timedOut || shutdown.forced || lines.at(-1) !== 'event=stopped') {
        throw new Error('room shutdown failure ' + JSON.stringify(shutdown));
      }
      const pid = windows ? Number(/^room_pid=(\d+)$/.exec(lines.shift())?.[1]) : child.pid;
      if (!pid) throw new Error('missing room process');
      return { lines, pid, shutdown };
    } finally { clearTimeout(timeout); }
  }
  // One budget from the spawn request, including synchronous spawn and
  // the confirmation turn. A late pipe callback may beat the timer.
  let timer;
  function arm() {
    const left = timeoutMs - elapsed();
    if (left <= 0) ready.reject(timeout());
    else timer = setTimeout(arm, Math.ceil(left));
  }
  arm();
  try {
    await ready.promise;
    if (elapsed() >= timeoutMs) throw timeout();
    const id = gate.confirm(child);
    started = true;
    const legacy = lines.some(line => line.startsWith('event=room_listen '));
    return { id, legacy, stop: () => stopping ??= stop() };
  } catch (error) {
    // Preserve the launch failure even when cleanup has its own failure.
    const failed = elapsed();
    error.elapsed_ms ??= Math.ceil(failed);
    await stop().catch(() => { error.cleanupFailed = true; });
    error.stop_ms = Math.ceil(elapsed() - failed);
    throw error;
  } finally { clearTimeout(timer); }
}
