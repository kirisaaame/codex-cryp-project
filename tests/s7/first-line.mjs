// Delay both Python readers, never Rust, Popen, the PID pipe or the watcher.
// This process alone substitutes the Python entry script. No launch option
// or environment switch enables delays in the actual launcher.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { createLauncher } from '../../server/experiments/launcher.mjs';
import { limitMs } from '../../server/experiments/readiness.mjs';
import { check, checkStartup, released, safe } from './check.mjs';

const script = `
import runpy, subprocess, sys, time
delay = int(sys.argv[1]) / 1000
sys.argv = sys.argv[2:]
class Deferred:
    def __init__(self, pipe):
        self.pipe = pipe
    def __iter__(self):
        time.sleep(delay)
        return iter(self.pipe)
    def close(self):
        self.pipe.close()
class Room(subprocess.Popen):
    def __enter__(self):
        self.stdout = Deferred(self.stdout)
        self.stderr = Deferred(self.stderr)
        return self
subprocess.Popen = Room
runpy.run_path(sys.argv[0])
`;

async function inject(delay, timeout) {
  const spawn = childProcess.spawn;
  const patch = mock.method(childProcess, 'spawn', (command, args, options) => {
    const [isolated, noSite, unbuffered, ...rest] = args;
    return spawn(command, [isolated, noSite, unbuffered, '-c', script, String(delay), ...rest], options);
  });
  syncBuiltinESMExports();
  let alias;
  const owner = createLauncher((key, line) => {
    if (line.startsWith('room_pid=')) alias = key;
  });
  try {
    const starting = owner.start('duplicate_request');
    if (timeout) {
      await assert.rejects(starting, e => e.code === 'ROOM_READY_TIMEOUT' && e.alias === alias);
    } else {
      const run = await starting;
      assert.equal(run.alias, alias);
      await owner.stop();
      await run.closed;
    }
    const life = JSON.parse(await readFile('artifacts/b17/' + alias + '/lifecycle.json', 'utf8'));
    const { startup_ms: t, readiness: r } = life;
    const stages = life.timeline.map(x => x.stage);
    checkStartup(life);
    check(life.alias === alias && life.boundUdpPort && life.stopped && !life.forced &&
      !life.interrupt_failure && !life.supervisorError && life.exit === 0 && life.room_exit === 0 &&
      life.elapsed_ms <= 3000 && stages.includes('sent_interrupt') && !stages.includes('stop_timeout'),
      'delayed reader cleanup');
    check(r.room_entry_ms >= delay - 2 && r.first_line_ms >= delay - 2 &&
      t.rust_after < t.entry_read && t.rust_after < limitMs && t.pid_received < limitMs,
      'expected delay before Python reads');
    if (timeout) {
      check(r.outcome === 'timeout' && r.last === 'room_spawned' && r.elapsed_ms >= limitMs &&
        !life.expected && !life.published && !stages.includes('published') &&
        stages.filter(s => s === 'ready_timeout').length === 1 &&
        stages.indexOf('ready_timeout') < stages.indexOf('stdin_end') &&
        stages.indexOf('stdin_end') < stages.indexOf('room_entered'), 'late publication or missing cancellation');
      if (process.platform === 'win32') {
        check(stages.includes('waiting_signal') && stages.indexOf('signal_ready') > stages.indexOf('waiting_signal') &&
          stages.indexOf('signal_ready') < stages.indexOf('sent_interrupt'), 'unconfirmed interrupt');
      }
    } else {
      check(r.outcome === 'ready' && r.elapsed_ms <= limitMs && life.expected && life.published,
        'short delay lost readiness');
    }
    await released(life);
    console.log(safe({ alias, injected: 'python_readers', delay, startup_ms: t, readiness: r,
      published: life.published, stop_ms: life.elapsed_ms, forced: life.forced, exit: life.exit,
      room_exit: life.room_exit, released: true }));
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
    await owner.stop();
  }
}

await inject(500, false);
await inject(limitMs + 400, true);
