import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { endpoint } from './public/probe.mjs';

export const rustBinary = resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug',
  process.platform === 'win32' ? 'quic-echo.exe' : 'quic-echo');

export function harness(stage) {
  const run = join('artifacts', 'quic', stage + '-' + randomUUID());
  mkdirSync(run, { recursive: true });
  console.log(run);
  function log(source, data) {
    const record = { at: new Date().toISOString(), ...data };
    console.log(source, JSON.stringify(record));
    appendFileSync(join(run, source + '.jsonl'), JSON.stringify(record) + '\n');
  }

  async function until(condition, label, ms = 6000) {
    const end = performance.now() + ms;
    while (!condition()) {
      if (performance.now() >= end) throw new Error('Timed out: ' + label);
      await delay(30);
    }
  }

  async function startRust(kind, url = endpoint, { frames = kind === 'frames' } = {}) {
    const child = spawn(rustBinary,
      ['--stop-on-stdin', ...(frames ? ['--frames'] : []),
        ...(kind && kind !== 'frames' ? ['--lab=' + kind] : [])], { windowsHide: true });
    const lines = [];
    let error, exited = false;
    child.on('error', e => { error = e; });
    child.once('close', () => { exited = true; });
    child.stderr.pipe(process.stderr, { end: false });
    createInterface({ input: child.stdout }).on('line', line => {
      log('rust', { pid: child.pid, kind, line });
      lines.push(line);
    });
    async function stop() {
      if (!exited) child.stdin.end();
      try {
        await until(() => exited, 'Rust shutdown', 4000);
        assert.equal(child.exitCode, 0);
        assert.ok(lines.includes('event=stopped'));
      } finally {
        if (!exited) child.kill();
      }
    }
    try {
      await until(() => exited || lines.some(l => l === 'event=ready url=' + url), 'Rust startup');
      if (error) throw error;
      assert.ok(!exited, 'Rust exited on startup. Check ports and certificates for ' + url);
    } catch (e) {
      if (!exited) child.kill();
      throw e;
    }
    return { lines, stop, pid: child.pid };
  }
  return { run, log, until, startRust };
}
