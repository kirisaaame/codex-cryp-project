import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createLauncher } from '../../prototypes/quic-echo/isolation.mjs';

// C's CLI does not implement --isolate yet. Exercise its real failure with
// supported switches while a separate ordinary game is live.
export async function missingCerts(cwd, legacy = false) {
  let page, exit, published = 0, expectedConfig;
  const lines = [];
  const launcher = createLauncher({
    onEvent(e) {
      if (e.event === 'https') page = e.tcpPort;
      if (e.event === 'running') published++;
      if (e.event === 'closed') exit = e;
    },
    spawnRust(_, args, options) {
      expectedConfig = 'event=room_config scenario=' + args[4] + ' experiment_run=' + args[5] + ' fixture=none';
      const child = spawn(join(cwd, 'target/debug/sgl-room'), [
        '--port', '0', '--certs', join(cwd, 'local-data', 'missing-' + randomUUID()),
        ...(legacy ? [] : ['--scenario', args[4], '--experiment-run', args[5]]),
      ], { ...options, cwd });
      createInterface({ input: child.stdout }).on('line', line => lines.push(line));
      return child;
    },
  });
  try {
    await assert.rejects(launcher.start(legacy ? 'normal' : 'duplicate_request'), /就绪前退出|启动失败/);
  } finally { await launcher.stop(); }
  // Select the format from the successful control process, never infer it
  // from a missing signal in this failed process. Do not print raw run IDs.
  const count = name => lines.filter(l => l.startsWith('event=' + name + ' ')).length;
  const config = count('room_config'), init = count('room_init');
  const roomReady = count('room_ready'), ready = count('ready');
  assert.ok(page && exit.code === 1 && !exit.forced && !ready && !published);
  if (legacy) {
    assert.ok(lines.every(l => l === 'event=room_ready rooms=0' ||
      l === 'event=room_ready scenario=normal experiment_run=none'));
  } else {
    assert.ok(lines.length === 2 && lines[0] === expectedConfig && lines[1] === 'event=room_init rooms=0');
    assert.ok(config === 1 && init === 1 && roomReady === 0);
  }
  for (const host of ['127.0.0.1', '::1']) {
    const socket = createServer().listen(page, host);
    await once(socket, 'listening');
    socket.close();
    await once(socket, 'close');
  }
  return { outcome: 'startup_failed', exit: exit.code, legacy, room_config: config, room_init: init,
    room_ready: roomReady, ready, published, page_released: true };
}
