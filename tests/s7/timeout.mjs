// Explicit fault injection only in this test process. Delay the Node reader
// after the supervisor reports a PID, while real room output can accumulate.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLauncher } from '../../server/experiments/launcher.mjs';
import { limitMs } from '../../server/experiments/readiness.mjs';
import { check, released, safe } from './check.mjs';

let alias, udpPort;
const owner = createLauncher((key, line) => {
  alias = key;
  if (line.startsWith('room_pid=')) {
    queueMicrotask(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, limitMs + 100));
  }
  if (line.startsWith('event=isolation ')) udpPort = Number(/ udp_port=(\d+) /.exec(line)?.[1]);
});
try {
  await assert.rejects(owner.start('cert_untrusted'), { code: 'ROOM_READY_TIMEOUT' });
  const life = JSON.parse(await readFile('artifacts/b17/' + alias + '/lifecycle.json', 'utf8'));
  const { readiness, timeline } = life;
  check(readiness.outcome === 'timeout' && readiness.elapsed_ms >= limitMs &&
    timeline.filter(t => t.stage === 'ready_timeout').length === 1 &&
    !timeline.some(t => t.stage === 'published') && !life.published && !life.expected &&
    life.stopped && !life.forced && life.exit === 0 && udpPort, 'timeout classification or cleanup');
  await released({ tcpPort: life.tcpPort, udpPort });
  console.log(safe({ alias, injected: 'blocked_reader', readiness, published: life.published,
    released: true, certificate: 'undetermined' }));
} finally { await owner.stop(); }
