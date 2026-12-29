// Loopback feasibility check only: stand in for the launcher's TCP and UDP
// sockets. Never open the firewall, advertise a code or listen on a LAN card.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { roomShutdown } from '../room-shutdown.mjs';

const host = '127.0.0.1';
const windows = process.platform === 'win32';
const binary = 'target/debug/sgl-room' + (windows ? '.exe' : '');
const env = { ...process.env };
delete env.SGL_QUIC_ISOLATION;
delete env.SSLKEYLOGFILE;
const options = { env, windowsHide: true };
const tcp = createServer(socket => socket.destroy());
const discovery = createSocket('udp4');

async function rebind(port) {
  const probe = createSocket('udp4');
  try {
    probe.bind(port, host);
    await once(probe, 'listening');
  } finally { probe.close(); }
}

async function independentRoom(occupied) {
  const child = spawn(windows ? 'python' : binary,
    [...(windows ? ['-u', 'tests/s6/ctrl_c.py'] : []), '--port', '0'],
    { ...options, stdio: ['pipe', 'pipe', 'ignore'] });
  const done = once(child, 'close');
  const lines = [];
  let port, timedOut = false;
  let deadline;
  function stop() {
    if (windows) {
      // ctrl_c.py supervises the room and enforces its own shutdown budget.
      if (!child.stdin.writableEnded) child.stdin.end('stop\n');
    } else if (!deadline) {
      child.kill('SIGINT');
      deadline = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 6000);
    }
  }
  const timer = setTimeout(() => { timedOut = true; stop(); }, 10000);
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', line => {
    lines.push(line);
    const ready = /^event=room_ready port=(\d+) /.exec(line);
    if (ready && !port && !timedOut) {
      port = Number(ready[1]);
      stop();
    }
  });
  try {
    const [code] = await done;
    assert.equal(code, 0);
    assert.ok(!timedOut && port > 0 && port !== occupied);
    assert.ok(!lines.includes('event=forced') && lines.at(-1) === 'event=stopped');
    roomShutdown(lines, { initial: 0, rooms: 0, connections: 0, cache: 0 });
    await rebind(port);
  } finally { clearTimeout(timer); clearTimeout(deadline); }
}

try {
  tcp.listen(0, host);
  await once(tcp, 'listening');
  const port = tcp.address().port;
  discovery.bind(port, host);
  await once(discovery, 'listening');
  const conflict = spawnSync(binary, ['--port', String(port)],
    { ...options, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' });
  if (conflict.error) throw conflict.error;
  assert.ok(conflict.status > 0 && !conflict.stdout.includes('event=room_ready'));
  assert.match(conflict.stderr, /bind 127\.0\.0\.1/);
  await independentRoom(port);
  assert.ok(tcp.listening && discovery.address().port === port);
  console.log('Loopback: TCP+UDP shared number, occupied UDP rejected before ready, separate QUIC stopped and rebound');
} finally {
  if (tcp.listening) tcp.close();
  discovery.close();
}
