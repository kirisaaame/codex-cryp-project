// Windows regression for a first-game timeout in the held-page run.
// --all separates the first read, final ready relay and Node event loop.
// No delay option is available in the real room, launcher or page runner.
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { checkStartup, released, safe } from '../s7/check.mjs';

const script = `
import runpy, subprocess, sys, time
mode = sys.argv[1]
sys.argv = sys.argv[2:]
class SlowReader:
    def __init__(self, pipe):
        self.pipe = pipe
    def __iter__(self):
        if mode == "ordinary_stdout_delay":
            time.sleep(8.4)
        for line in self.pipe:
            if mode == "ordinary_ready_delay" and line.startswith(b"event=ready "):
                time.sleep(8.4)
            yield line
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
  const mode = process.argv[3];
  const spawn = childProcess.spawn;
  const patch = mock.method(childProcess, 'spawn', (command, args, options) => {
    if (options?.env?.SGL_S6_STARTUP_TRACE !== '1') return spawn(command, args, options);
    if (mode === 'ordinary_node_delay') {
      const child = spawn(command, args, options);
      child.once('spawn', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8400));
      return child;
    }
    const [unbuffered, ...rest] = args;
    return spawn(command, [unbuffered, '-c', script, mode, ...rest], options);
  });
  syncBuiltinESMExports();
  try {
    process.argv.splice(2, 2, '.', '--hold-stale');
    await import('./page.mjs');
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
} else {
  await probe('ordinary_stdout_delay', 'room_spawned');
  if (process.argv.includes('--all')) {
    await probe('ordinary_ready_delay', 'policy');
    await probe('ordinary_node_delay', 'spawn');
  }
}

async function probe(injected, last) {
  const child = spawnSync(process.execPath, [process.argv[1], '--inject', injected], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  const run = /B-16\.3 failed: (B163-[a-f0-9]{20}) .* first game ROOM_READY_TIMEOUT/.exec(child.stderr)?.[1];
  assert(run, 'expected first game failure');
  const dir = 'artifacts/b163/' + run;
  writeFileSync(dir + '/injected.json', safe({ run, injected, delay_ms: 8400 }),
    { flag: 'wx' });
  assert(!existsSync(dir + '/report.json'));
  const data = JSON.parse(readFileSync(dir + '/startup.json', 'utf8'));
  assert.equal(data.run, run);
  assert.equal(data.staleMode, 'held');
  assert(data.tcp_rebound && data.rooms.length === 1);
  const [life] = data.rooms;
  checkStartup(life);
  const { readiness: r, startup_ms: t } = life;
  assert(r.outcome === 'timeout' && r.limit_ms === 8000 && r.elapsed_ms >= 8000 && r.last === last);
  assert(t.ready_after < 8000 && t.ready_received >= 8000);
  if (injected === 'ordinary_node_delay') {
    assert(t.ready_forwarded < 8000 && t.entry_received >= 8000);
  } else {
    assert(t.entry_received < 8000 && t.ready_read >= 8400);
    assert(injected === 'ordinary_stdout_delay' ? t.stdout_read >= 8400 : t.stdout_received < 8000);
    assert(life.timeline.some(x => x.stage === 'bound' && x.ms < 8000));
  }
  const events = life.timeline.map(x => x.stage);
  assert(events.includes('ready') && !events.includes('confirmed') && events.includes('sent_interrupt'));
  assert(life.timeline.some(x => x.stage === 'ready' && x.ms >= 8000));
  assert(life.exit === 0 && life.room_exit === 0 && life.stopped && !life.forced && !life.cleanup_failed &&
    !life.interrupt_failure && !life.supervisorError && life.udp_rebound);
  await released({ tcpPort: 3000, udpPort: 4433 });
  console.log(safe({ run, injected, readiness: r, startup_ms: t, stop_ms: life.stop_ms }));
}
