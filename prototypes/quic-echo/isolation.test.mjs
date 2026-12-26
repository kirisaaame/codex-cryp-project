import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { checkLoopback, createLauncher } from './isolation.mjs';

async function bind(type, host, port) {
  const socket = type === 'tcp' ? createServer() : createSocket(host === '::1' ? 'udp6' : 'udp4');
  if (type === 'tcp') socket.listen(port, host);
  else socket.bind(port, host);
  await once(socket, 'listening');
  return socket;
}

async function rebind({ tcpPort, udpPort }) {
  for (const host of ['127.0.0.1', '::1']) {
    for (const [type, port] of [['tcp', tcpPort], ['udp', udpPort]]) {
      if (!port) continue;
      const socket = await bind(type, host, port);
      socket.close();
      await once(socket, 'close');
    }
  }
}

test('only local, named scenarios and numeric ports can start a run', async () => {
  checkLoopback([{ address: '::1' }, { address: '127.0.0.1' }]);
  for (const list of [[], ['192.0.2.10'], ['::1', '192.0.2.1'], ['::ffff:192.0.2.1']]) {
    assert.throws(() => checkLoopback(list.map(address => ({ address }))));
  }
  const launcher = createLauncher();
  for (const name of ['__proto__', 'constructor', '../trusted', 'https://example.com', '--lab=trusted']) {
    await assert.rejects(launcher.start(name));
  }
  for (const udpPort of [-1, 65536, '4433', 4.5]) await assert.rejects(launcher.start('normal', { udpPort }));
  for (const extra of [{ host: 'example.com' }, { endpoint: 'https://192.0.2.1/game' }, { fixture: 'untrusted' }]) {
    await assert.rejects(launcher.start('normal', extra), /配置/);
  }
});

test('partially bound HTTPS and failed UDP startup release only owned sockets', async t => {
  const events = [];
  const launcher = createLauncher({ onEvent: e => events.push(e) });
  t.after(() => launcher.stop());
  const tcp = await bind('tcp', '::1', 0);
  const udp = await bind('udp', '::1', 0);
  t.after(() => { tcp.close(); udp.close(); });
  const tcpPort = tcp.address().port, udpPort = udp.address().port;
  await assert.rejects(launcher.start('normal', { tcpPort }), { code: 'EADDRINUSE' });
  (await bind('tcp', '127.0.0.1', tcpPort)).close();
  await assert.rejects(launcher.start('normal', { udpPort }), /port_in_use/);
  await rebind({ tcpPort: events.find(e => e.event === 'https').tcpPort });
  (await bind('udp', '127.0.0.1', udpPort)).close();
  assert.equal(tcp.address().port, tcpPort);
  assert.equal(udp.address().port, udpPort);
});

test('missing child certificates and interruption after spawn roll back HTTPS and await child close', async t => {
  const before = process.env.SSLKEYLOGFILE;
  process.env.SSLKEYLOGFILE = 'B08_PRIVATE';
  t.after(() => {
    if (before === undefined) delete process.env.SSLKEYLOGFILE;
    else process.env.SSLKEYLOGFILE = before;
  });
  const empty = mkdtempSync(join(tmpdir(), 'sgl-empty-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  for (const missing of [true, false]) {
    let tcpPort, exited = false;
    const cancel = new AbortController();
    const launcher = createLauncher({
      onEvent(e) { if (e.event === 'https') tcpPort = e.tcpPort; },
      spawnRust(binary, args, options) {
        assert.equal(options.env.SSLKEYLOGFILE, undefined);
        const child = spawn(binary, args, { ...options, cwd: missing ? empty : process.cwd() });
        child.once('close', () => { exited = true; });
        if (!missing) cancel.abort();
        return child;
      },
    });
    t.after(() => launcher.stop());
    await assert.rejects(launcher.start('forged_value', { signal: cancel.signal }), missing ? /certificate_io/ : { name: 'AbortError' });
    assert.ok(exited && tcpPort);
    await rebind({ tcpPort });
  }
});

test('startup observer failure is reported after the child and page are closed', async t => {
  let tcpPort, closed;
  const launcher = createLauncher({ onEvent(e) {
    if (e.event === 'https') tcpPort = e.tcpPort;
    if (e.event === 'rust' && e.observation === 'isolation') throw new Error('observer failed');
    if (e.event === 'closed') closed = e;
  } });
  t.after(() => launcher.stop());
  await assert.rejects(launcher.start('normal'), /observer failed/);
  assert.equal(closed.code, 0);
  await rebind({ tcpPort });
});

test('simultaneous launchers keep separate listeners, processes and cancellation scopes', async t => {
  const a = createLauncher(), b = createLauncher();
  t.after(() => Promise.all([a.stop(), b.stop()]));
  const cancel = new AbortController();
  const [one, two] = await Promise.all([a.start('cert_hostname', { signal: cancel.signal }), b.start('normal')]);
  for (const key of ['tcpPort', 'udpPort', 'run_id', 'pid', 'fingerprint']) assert.notEqual(one[key], two[key]);
  cancel.abort();
  assert.ok((await one.closed).expected);
  await rebind(one);
  await assert.rejects(bind('tcp', '127.0.0.1', two.tcpPort), { code: 'EADDRINUSE' });
  await assert.rejects(bind('udp', '::1', two.udpPort), { code: 'EADDRINUSE' });
  await b.stop();
  assert.ok((await two.closed).expected);
  await rebind(two);
});

test('switch, double stop, restart on same ports and unexpected exit release both families', async t => {
  let child;
  const launcher = createLauncher({ spawnRust(...args) { return child = spawn(...args); } });
  t.after(() => launcher.stop());
  const first = await launcher.start('duplicate_request');
  const second = await launcher.start('forged_value');
  assert.notEqual(first.run_id, second.run_id);
  assert.notEqual(first.pid, second.pid);
  assert.equal((await first.closed).expected, true);
  await Promise.all([launcher.stop(), launcher.stop()]);
  await rebind(first);
  await rebind(second);
  const restart = await launcher.start('normal', { tcpPort: first.tcpPort, udpPort: first.udpPort });
  assert.notEqual(restart.run_id, first.run_id);
  child.kill();
  assert.equal((await restart.closed).expected, false);
  await rebind(restart);
});

test('a pending TLS handshake does not delay stop; a superseded startup cannot revive', async t => {
  const launcher = createLauncher();
  t.after(() => launcher.stop());
  const stale = launcher.start('cert_untrusted');
  const newest = launcher.start('normal');
  await assert.rejects(stale, { name: 'AbortError' });
  const run = await newest;
  const socket = connect(run.tcpPort, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const timer = setTimeout(() => socket.destroy(), 3100);
  try {
    const before = performance.now();
    await launcher.stop();
    assert.ok(performance.now() - before < 3000);
    await rebind(run);
  } finally { clearTimeout(timer); socket.destroy(); }
});

test('loss of the launcher closes its stdin pipe and frees the isolated UDP listener', async t => {
  const script = `
    import { createLauncher } from './prototypes/quic-echo/isolation.mjs';
    const { tcpPort, udpPort } = await createLauncher().start('normal');
    process.send({ tcpPort, udpPort });
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', script],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  t.after(() => { if (!owner.killed) owner.kill(); });
  const [ports] = await once(owner, 'message', { signal: AbortSignal.timeout(9000) });
  const exited = once(owner, 'close');
  owner.kill();
  await exited;
  const deadline = performance.now() + 3000;
  for (;;) {
    try { await rebind(ports); break; }
    catch (error) {
      if (error.code !== 'EADDRINUSE' || performance.now() >= deadline) throw error;
      await delay(30);
    }
  }
});
