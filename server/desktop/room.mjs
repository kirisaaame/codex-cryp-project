import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startup } from '../../prototypes/quic-echo/startup.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

export function launchRoom(fixture, { observeTiming } = {}) {
  if (fixture !== undefined && !['trusted', 'untrusted'].includes(fixture)) throw new Error('Invalid fixture');
  if (observeTiming !== undefined && (typeof observeTiming !== 'function' || fixture !== undefined)) {
    throw new Error('Invalid timing observer');
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(SGL_|SSLKEYLOGFILE$)/i.test(key)) delete env[key];
  // Only the local performance runner supplies this callback. Never inherit
  // a measurement flag in an ordinary desktop or certificate session.
  if (observeTiming) env.SGL_S9_TIMING = '1';
  const child = spawn(process.env.SGL_DESKTOP_PYTHON || 'python', ['-I', '-u', join(root, 'server/desktop/room.py'), ...(fixture ? [fixture] : [])], {
    cwd: root, windowsHide: true, env, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const gate = startup({ udp: 4433 });
  const ready = Promise.withResolvers();
  const closed = new Promise(resolve => child.once('close', resolve));
  const fail = () => ready.reject(new Error('room'));
  child.on('error', fail);
  child.stdin.on('error', fail);
  closed.then(fail);
  const timer = setTimeout(fail, 12000);
  let started = false;
  let stopped = false, observationFailed = false;
  createInterface({ input: child.stdout }).on('line', line => {
    stopped = line === 'event=stopped';
    if (observeTiming && !observationFailed && line.startsWith('event=s9_')) {
      try { observeTiming(line); }
      catch { observationFailed = true; fail(); }
    }
    if (started) return;
    try {
      if (gate.observe(line)) setImmediate(ready.resolve);
    } catch { fail(); }
  });
  return {
    closed,
    async wait() {
      try {
        await ready.promise;
        gate.confirm(child);
        started = true;
      } finally { clearTimeout(timer); }
    },
    async close() {
      if (child.stdin.writable) child.stdin.end('q');
      const timeout = setTimeout(() => child.kill(), 8000);
      try {
        const code = await closed;
        return !observationFailed && (!started || (code === 0 && stopped));
      } finally { clearTimeout(timeout); }
    },
  };
}
