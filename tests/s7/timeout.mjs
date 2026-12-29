// Explicit fault injection only in this test process, before and after Popen.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { createLauncher } from '../../server/experiments/launcher.mjs';
import { limitMs } from '../../server/experiments/readiness.mjs';
import { check, released, safe } from './check.mjs';

const block = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, limitMs + 100);
// Hold up spawn's return, as can happen under load. The real supervisor
// must receive EOF without a permit, even if its stderr beats the timer.
const early = createLauncher();
const spawn = childProcess.spawn;
const delayed = mock.method(childProcess, 'spawn', (...args) => {
  const child = spawn(...args);
  block();
  return child;
});
syncBuiltinESMExports();
try {
  let key;
  await assert.rejects(early.start('cert_hostname'), error => {
    key = error.message.match(/B17-[a-f0-9]{20}$/)?.[0];
    return error.code === 'ROOM_READY_TIMEOUT' && !!key;
  });
  const life = JSON.parse(await readFile('artifacts/b17/' + key + '/lifecycle.json', 'utf8'));
  const { readiness, timeline } = life;
  check(readiness.outcome === 'timeout' && readiness.last === 'spawn' && readiness.spawn_ms >= limitMs &&
    readiness.supervisor_ms >= limitMs && readiness.popen_ms === undefined && life.room_exit === undefined &&
    !life.published && !life.expected && !life.forced && !life.supervisorError && life.exit === 1 &&
    timeline.some(t => t.stage === 'spawn_skipped') && !timeline.some(t => t.stage === 'room_spawned'),
    'late supervisor started a room');
  await released(life);
  console.log(safe({ alias: key, injected: 'delayed_spawn_return', readiness, skipped: true,
    released: true, certificate: 'undetermined' }));
} finally {
  delayed.mock.restore();
  syncBuiltinESMExports();
  await early.stop();
}

let alias, udpPort;
const owner = createLauncher((key, line) => {
  alias = key;
  if (line.startsWith('room_pid=')) {
    queueMicrotask(block);
  }
  if (line.startsWith('event=isolation ')) udpPort = Number(/ udp_port=(\d+) /.exec(line)?.[1]);
});
try {
  await assert.rejects(owner.start('cert_untrusted'), { code: 'ROOM_READY_TIMEOUT' });
  const life = JSON.parse(await readFile('artifacts/b17/' + alias + '/lifecycle.json', 'utf8'));
  const { readiness, timeline } = life;
  check(life.room_exit === 0 && life.room_ms?.signal_ready <= life.room_ms?.bind_start &&
    life.room_ms.bound >= life.room_ms.bind_start && life.room_ms.interrupted >= life.room_ms.bound,
    'room signal and bind phases');
  check(readiness.outcome === 'timeout' && readiness.elapsed_ms >= limitMs &&
    timeline.filter(t => t.stage === 'ready_timeout').length === 1 &&
    !timeline.some(t => t.stage === 'published') && !life.published && !life.expected &&
    life.stopped && !life.forced && life.exit === 0 && udpPort, 'timeout classification or cleanup');
  await released({ tcpPort: life.tcpPort, udpPort });
  console.log(safe({ alias, injected: 'blocked_reader', readiness, room_ms: life.room_ms, published: life.published,
    released: true, certificate: 'undetermined' }));
} finally { await owner.stop(); }
