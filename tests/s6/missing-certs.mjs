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
export async function missingCerts(cwd) {
  let page, exit, published = 0, markers = 0, ready = 0;
  const launcher = createLauncher({
    onEvent(e) {
      if (e.event === 'https') page = e.tcpPort;
      if (e.event === 'running') published++;
      if (e.event === 'closed') exit = e;
    },
    spawnRust(_, args, options) {
      const child = spawn(join(cwd, 'target/debug/sgl-room'), [
        '--port', '0', '--certs', join(cwd, 'local-data', 'missing-' + randomUUID()),
        '--scenario', args[4], '--experiment-run', args[5],
      ], { ...options, cwd });
      createInterface({ input: child.stdout }).on('line', line => {
        if (line.startsWith('event=room_ready ')) markers++;
        if (line.startsWith('event=ready ')) ready++;
      });
      return child;
    },
  });
  try {
    await assert.rejects(launcher.start('duplicate_request'), /就绪前退出|启动失败/);
  } finally { await launcher.stop(); }
  assert.ok(page && exit.code === 1 && !exit.forced && !ready && !published);
  for (const host of ['127.0.0.1', '::1']) {
    const socket = createServer().listen(page, host);
    await once(socket, 'listening');
    socket.close();
    await once(socket, 'close');
  }
  return { outcome: 'startup_failed', exit: exit.code, markers, ready, published, page_released: true };
}
