import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { harness } from './harness.mjs';
import { withFirefox } from './firefox.mjs';
import { origin, serve, labCerts } from './serve.mjs';

const { log, until, startRust } = harness('S02');
const ports = { trusted: 4433, untrusted: 4434, hostname: 4435 };
const url = kind => 'https://localhost:' + ports[kind] + '/game';
const dir = 'local-data/certs/quic-s2';
const negotiated = 'event=server_hello tls=1.3 suite=TLS_AES_256_GCM_SHA384 group=X25519 selected_psk=';
const cleanups = [];
const errors = [];

function certificate(kind) {
  const file = dir + '/' + kind + '/server.pem';
  const leaf = new X509Certificate(readFileSync(file));
  const ca = dir + '/trusted/ca.pem';
  const result = spawnSync(process.env.OPENSSL_PATH || 'openssl', [
    'verify', '-CAfile', ca, '-no-CApath', '-no-CAstore', '-purpose', 'sslserver', '-verify_hostname', 'localhost', file,
  ], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
  if (result.error) throw result.error;
  const code = result.status === 0 ? 0 : Number(result.stderr.match(/error (\d+) at/)?.[1]);
  log('fixtures', { kind, url: url(kind), origin, fingerprint: leaf.fingerprint256, san: leaf.subjectAltName,
    trustedRoot: new X509Certificate(readFileSync(ca)).fingerprint256, opensslVerifyCode: code });
  assert.equal(code, { trusted: 0, untrusted: 20, hostname: 62 }[kind]);
}

async function attempt(page, endpoint, operation, id) {
  const result = await page.evaluate(async ({ endpoint, operation, id }) => {
    const { readId, encodeId } = await import('/probe.mjs');
    const wt = new WebTransport(endpoint, { allowPooling: false, requireUnreliable: true });
    let timer;
    const stages = [];
    const done = wt.closed.then(() => 'closed', error => error.name);
    async function exchange() {
      await wt.ready;
      stages.push('ready');
      if (operation === 'deny') return 'unexpected_ready';
      if (operation === 'datagram') {
        await wt.datagrams.writable.getWriter().write(Uint8Array.of(1));
      } else if (operation === 'uni') {
        const uni = await wt.createUnidirectionalStream();
        await uni.getWriter().write(Uint8Array.of(1));
      } else {
        const stream = await wt.createBidirectionalStream();
        const writer = stream.writable.getWriter();
        if (operation === 'second_bi') {
          await writer.write(Uint8Array.of(1));
          const second = await wt.createBidirectionalStream();
          await second.writable.getWriter().write(Uint8Array.of(2));
        } else {
          stages.push('send');
          await writer.write(encodeId(id));
          await writer.close();
          return await readId(stream.readable.getReader());
        }
      }
      return done;
    }
    try {
      const outcome = await Promise.race([exchange().catch(error => error.name), done,
        new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 5500); })]);
      return { stages, outcome };
    } finally {
      clearTimeout(timer);
      wt.close();
    }
  }, { endpoint, operation, id });
  log('browser', { origin: new URL(page.url()).origin, endpoint, operation, id, ...result });
  return result;
}

async function normal(page, server, id) {
  const start = server.lines.length;
  const result = await attempt(page, url('trusted'), 'echo', id);
  assert.deepEqual(result, { stages: ['ready', 'send'], outcome: id });
  await until(() => server.lines.slice(start).some(l => l.includes('event=udp ')), 'UDP evidence');
  // Sequential, one handshake per interval. Do not attribute a shared diagnostic
  // to a session if another handshake has interleaved.
  const lines = server.lines.slice(start);
  const only = pattern => {
    const found = lines.filter(l => pattern.test(l));
    assert.equal(found.length, 1, String(pattern));
    return found[0];
  };
  const incoming = only(/event=incoming /);
  const session = incoming.split(' ')[0];
  const hello = only(/^event=server_hello /);
  assert.ok(hello.startsWith(negotiated));
  const accepted = only(/event=accepted alpn=h3 /);
  const udp = only(/event=udp /);
  const peer = incoming.split('peer=')[1];
  assert.ok(accepted === session + ' event=accepted alpn=h3 peer=' + peer);
  assert.ok(udp.startsWith(session + ' event=udp port=4433 peer=' + peer + ' '));
  assert.match(udp, / rx=[1-9]\d* tx=[1-9]\d* rx_bytes=[1-9]\d* tx_bytes=[1-9]\d*$/);
  const sequence = [incoming, hello, accepted, session + ' event=stream early=false',
    session + ' event=received id=' + id, session + ' event=sent id=' + id, udp];
  let previous = -1;
  for (const line of sequence) {
    const pos = lines.indexOf(line);
    assert.ok(pos > previous, 'unexpected event order: ' + line);
    previous = pos;
  }
  log('evidence', { id, pid: server.pid, session, hello, udp });
}

async function nativeCheck(server) {
  const start = server.lines.length;
  const file = process.platform === 'win32' ? 'session-check.exe' : 'session-check';
  const { stdout } = await promisify(execFile)(resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug', 'examples', file),
    { timeout: 16000, windowsHide: true });
  for (const line of stdout.trim().split(/\r?\n/)) log('native', { line });
  assert.match(stdout, /foreign_stream rejected=BufferedStreamRejected/);
  assert.match(stdout, /resume_offer max_early_data=0/);
  assert.doesNotMatch(stdout, /resume_offer max_early_data=[1-9]/);
  assert.match(stdout, /event=aes128_only result=failed/);
  await until(() => server.lines.slice(start).filter(l => l.includes('event=closed')).length === 4, 'native shutdown');
  const lines = server.lines.slice(start);
  const hellos = lines.filter(l => l.startsWith('event=server_hello'));
  assert.equal(hellos.length, 3);
  assert.equal(hellos[0], negotiated + 'false');
  assert.equal(hellos[1], negotiated + 'true');
  assert.equal(lines.filter(l => l.endsWith('event=stream early=false')).length, 3);
  assert.equal(lines.filter(l => l.includes('event=accepted')).length, 3);
  assert.equal(lines.filter(l => l.includes('event=error')).length, 1);
  assert.deepEqual(lines.filter(l => l.includes('event=received')).map(l => l.split('id=')[1]), ['3101', '3102', '3103']);
}

async function check(browser) {
  log('browser', { version: browser.version(), node: process.version, origin });
  const page = await browser.newPage();
  function watch(p) {
    p.on('pageerror', e => errors.push(e.name));
    p.on('websocket', () => errors.push('WebSocket fallback'));
  }
  watch(page);
  await page.goto(origin);
  const server = await startRust('trusted', url('trusted'));
  try {
    await normal(page, server, 2101);
    for (const kind of ['untrusted', 'hostname']) {
      const bad = await startRust(kind, url(kind));
      try {
        const result = await attempt(page, url(kind), 'deny');
        assert.deepEqual(result.stages, []);
        assert.equal(result.outcome, 'WebTransportError');
        await until(() => bad.lines.some(l => l.includes('event=error')), kind + ' handshake failure');
        assert.ok(bad.lines.some(l => l.startsWith(negotiated)));
      } finally {
        await bad.stop();
      }
      assert.ok(!bad.lines.some(l => /event=(accepted|received|sent)/.test(l)));
      log('evidence', { kind, pid: bad.pid, accepted: 0, processed: 0 });
    }
    await normal(page, server, 2102);
    const other = await browser.newPage();
    watch(other);
    await other.goto('https://localhost:3001');
    for (const field of ['origin', 'path', 'second_bi', 'uni', 'datagram']) {
      const start = server.lines.length;
      const denied = ['origin', 'path'].includes(field);
      const target = url('trusted') + (field === 'path' ? '/wrong' : '');
      const result = await attempt(field === 'origin' ? other : page, target, denied ? 'deny' : field);
      assert.deepEqual(result.stages, denied ? [] : ['ready']);
      assert.notEqual(result.outcome, 'timeout');
      await until(() => server.lines.slice(start).some(l => l.endsWith('event=rejected field=' + field)), field);
      await until(() => server.lines.slice(start).some(l => l.endsWith('event=closed')), field + ' cleanup');
      assert.ok(!server.lines.slice(start).some(l => l.includes('event=received')));
    }
    await other.close();
    await nativeCheck(server);
  } finally {
    await server.stop();
  }
  const offline = await attempt(page, url('trusted'), 'echo', 2199);
  assert.deepEqual(offline.stages, []);
  assert.ok(['WebTransportError', 'timeout'].includes(offline.outcome));
  assert.deepEqual(errors, []);
}

try {
  for (const kind of Object.keys(ports)) certificate(kind);
  cleanups.push(await serve({ lab: true }));
  cleanups.push(await serve({ lab: true, wrongOrigin: true }));
  await withFirefox(check, { dir: labCerts });
} finally {
  await Promise.all(cleanups.map(close => close()));
}
log('evidence', { result: 'passed' });
