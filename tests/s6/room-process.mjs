import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startup } from '../../prototypes/quic-echo/startup.mjs';

export async function startRoom(cwd, { seen, spawnRoom = spawn, timeoutMs = 8000 } = {}) {
  const windows = process.platform === 'win32';
  const helper = fileURLToPath(new URL('./ctrl_c.py', import.meta.url));
  const env = { ...process.env };
  delete env.SSLKEYLOGFILE;
  const child = spawnRoom(windows ? 'python' : join(cwd, 'target/debug/sgl-room'), windows ? ['-u', helper] : [],
    { cwd, windowsHide: true, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const gate = startup({ udp: 4433, seen });
  const lines = [], ready = Promise.withResolvers();
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', ready.reject);
  child.stdin.on('error', ready.reject);
  closed.then(() => ready.reject(new Error('room startup exit')));
  let started = false;
  createInterface({ input: child.stdout }).on('line', line => {
    lines.push(line);
    if (started) return;
    try {
      // Drain any queued duplicate, fault or stop before exposing the room.
      if (gate.observe(line)) setImmediate(ready.resolve);
    } catch (error) { ready.reject(error); }
  });
  let stopping;
  async function stop() {
    if (windows) child.stdin.end('stop\n');
    else child.kill('SIGINT');
    const timeout = setTimeout(() => child.kill(), 9000);
    try {
      if (await closed !== 0 || lines.at(-1) !== 'event=stopped') throw new Error('room shutdown failure');
      const pid = windows ? Number(/^room_pid=(\d+)$/.exec(lines.shift())?.[1]) : child.pid;
      if (!pid) throw new Error('missing room process');
      return { lines, pid };
    } finally { clearTimeout(timeout); }
  }
  const timer = setTimeout(() => ready.reject(new Error('room timeout')), timeoutMs);
  try {
    await ready.promise;
    const id = gate.confirm(child);
    started = true;
    const legacy = lines.some(line => line.startsWith('event=room_listen '));
    return { id, legacy, stop: () => stopping ??= stop() };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  } finally { clearTimeout(timer); }
}
