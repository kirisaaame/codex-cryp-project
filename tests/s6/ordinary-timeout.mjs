// Windows regression for a first-game timeout in the held-page run.
// Delay only the supervisor's first stdout read. The actual room, stderr
// diagnostics, PID, watcher, page runner and original 8 s deadline stay live.
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { checkStartup, released, safe } from '../s7/check.mjs';

const script = `
import runpy, subprocess, sys, time
sys.argv = sys.argv[1:]
class SlowReader:
    def __init__(self, pipe):
        self.pipe = pipe
    def __iter__(self):
        time.sleep(8.4)
        return iter(self.pipe)
    def close(self):
        self.pipe.close()
class Room(subprocess.Popen):
    def __enter__(self):
        self.stdout = SlowReader(self.stdout)
        return self
subprocess.Popen = Room
runpy.run_path(sys.argv[0])
`;

if (process.platform !== 'win32') {
  console.log('Skipped Windows ordinary supervisor regression');
} else if (process.argv[2] === '--inject') {
  const spawn = childProcess.spawn;
  const patch = mock.method(childProcess, 'spawn', (command, args, options) => {
    if (options?.env?.SGL_S6_STARTUP_TRACE !== '1') return spawn(command, args, options);
    const [unbuffered, ...rest] = args;
    return spawn(command, [unbuffered, '-c', script, ...rest], options);
  });
  syncBuiltinESMExports();
  try {
    process.argv.splice(2, 1, '.', '--hold-stale');
    await import('./page.mjs');
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
} else {
  const child = spawnSync(process.execPath, [process.argv[1], '--inject'], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  const run = /B-16\.3 failed: (B163-[a-f0-9]{20}) .* first game /.exec(child.stderr)?.[1];
  assert(run, 'expected first game failure');
  const dir = 'artifacts/b163/' + run;
  writeFileSync(dir + '/injected.json', safe({ run, injected: 'ordinary_stdout_delay', delay_ms: 8400 }),
    { flag: 'wx' });
  assert(!existsSync(dir + '/report.json'));
  const data = JSON.parse(readFileSync(dir + '/startup.json', 'utf8'));
  assert.equal(data.run, run);
  assert.equal(data.staleMode, 'held');
  assert(data.tcp_rebound && data.rooms.length === 1);
  const [life] = data.rooms;
  checkStartup(life);
  const { readiness: r, startup_ms: t } = life;
  assert(r.outcome === 'timeout' && r.limit_ms === 8000 && r.elapsed_ms >= 8000 && r.last === 'room_spawned');
  assert(t.rust_after < 8000 && t.entry_received < 8000 && t.stdout_read >= 8400);
  const events = life.timeline.map(x => x.stage);
  assert(events.includes('ready') && !events.includes('confirmed') && events.includes('sent_interrupt'));
  assert(life.timeline.some(x => x.stage === 'bound' && x.ms < 8000));
  assert(life.timeline.some(x => x.stage === 'ready' && x.ms >= 8000));
  assert(life.exit === 0 && life.room_exit === 0 && life.stopped && !life.forced && !life.cleanup_failed &&
    !life.interrupt_failure && !life.supervisorError && life.udp_rebound);
  await released({ tcpPort: 3000, udpPort: 4433 });
  console.log(safe({ run, injected: 'ordinary_stdout_delay', readiness: r, startup_ms: t, stop_ms: life.stop_ms }));
}
