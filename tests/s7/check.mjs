import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { verifyCodes } from '../../prototypes/quic-echo/certificate-evidence.mjs';
import { indexTransport } from '../s6/correlate.mjs';
import { roomShutdown } from '../room-shutdown.mjs';

export function check(ok, label) {
  if (!ok) throw new Error('S7: ' + label);
}

// Common wall origin for these observations only. Either side of a pipe
// may run before the writer resumes, including before Popen returns.
export function checkStartup({ startup_ms: t, readiness: r, clockSkew, generation }) {
  check(t && !clockSkew, 'startup clock unavailable');
  function ordered(...names) {
    return names.every((name, i) => Number.isSafeInteger(t[name]) && t[name] >= 0 &&
      (!i || t[name] >= t[names[i - 1]]));
  }
  // Date.now() in Node may lag precise FILETIME on Windows by one
  // system tick. Keep the observed values, including small inversions.
  function received(read, delivered) {
    return ordered(delivered) && t[delivered] + 20 >= t[read];
  }
  check(ordered('popen_start', 'popen_return') && received('popen_return', 'pid_received') &&
    ordered('popen_start', 'rust_before', 'rust_after') &&
    ordered('popen_return', 'entry_read') && received('entry_read', 'entry_received') &&
    ordered('rust_before', 'entry_read') &&
    ordered('popen_return', 'stdout_read') && received('stdout_read', 'stdout_received') &&
    ordered('rust_after', 'stdout_read'), 'startup clock order');
  if (generation !== undefined) {
    // Reader and writer can resume in either order after a pipe write.
    // Never require ready_after <= ready_read or flushed <= received.
    check(ordered('rust_after', 'prepare_start', 'prepared', 'ready_before', 'ready_after') &&
      ordered('ready_before', 'ready_read', 'ready_forwarded') &&
      ordered('stdout_read', 'ready_read') && received('ready_read', 'ready_received'),
      'ordinary final ready clock order');
  }
  // Cross-check wall offsets against local monotonic durations. No new
  // readiness deadline and no ordering between stdout and stderr delivery.
  check(Math.abs(t.popen_return - t.popen_start - r.popen_ms) <= 20 &&
    Math.abs(t.entry_read - t.popen_return - r.room_entry_ms) <= 20 &&
    Math.abs(t.stdout_read - t.popen_return - r.first_line_ms) <= 20, 'startup clock mismatch');
}

// The suite is stored under the isolated control's alias. The child also
// runs a separate 'ordinary' probe, which is never the default-port game.
export function checkParallelLink({ alias, suite, candidate }, manifest, control) {
  check(alias !== suite && manifest.defaultRoomAlias === alias && manifest.controlAlias === suite,
    'parallel room aliases');
  check(isDeepStrictEqual(candidate, manifest.candidate) && isDeepStrictEqual(candidate, control.candidate),
    'parallel candidate');
  const rows = manifest.results;
  check(rows.length === 16 && rows.every(r => r.alias !== alias && r.interrupted !== alias &&
    r.interrupted !== suite && (r.stage === 'control') === (r.alias === suite)) &&
    rows.filter(r => r.stage === 'control').length === 1, 'parallel control row');
  check(control.alias === suite && control.label === 'control' && control.lifecycle?.alias === suite &&
    control.lifecycle.scenario === 'normal' && control.lifecycle.expected === true, 'parallel control result');
}

export async function released({ tcpPort, udpPort, boundUdpPort }) {
  check(!boundUdpPort || !udpPort || udpPort === boundUdpPort, 'observed UDP port');
  udpPort ??= boundUdpPort;
  for (const host of ['127.0.0.1', '::1']) {
    for (const [tcp, port] of [[true, tcpPort], [false, udpPort]]) {
      if (!port) continue;
      const socket = tcp ? createServer() : createSocket(host === '::1' ? 'udp6' : 'udp4');
      try {
        if (tcp) socket.listen(port, host);
        else socket.bind(port, host);
        await once(socket, 'listening');
      } finally { socket.close(); }
    }
  }
}

export function wireFor(run, lines) {
  const selected = lines.filter(l => l.startsWith('event=cert_selected '));
  const wire = indexTransport(lines.filter(l => !l.startsWith('event=cert_selected ')), run.pid, run.run_id);
  check(wire.id === run.instance && wire.port === run.udpPort && selected.length === wire.connections.length &&
    selected.every(l => l === 'event=cert_selected sha256=' + run.fingerprint), 'certificate binding');
  for (const c of wire.connections) {
    const [hello, join] = c.requests;
    check(c.accepted < c.stream && wire.rows[c.stream - 1].early === false &&
      hello.code === 'HelloAck' && hello.message_seq === 1 && hello.written < join.decode &&
      join.code === 'JoinRoomResult' && join.message_seq === 2, 'hello before business');
  }
  return wire;
}

export function verifyFailure(run, lines, outcome, diagnostic, format) {
  const { fixture, fingerprint, udpPort } = run;
  check(outcome === 'WebTransportError' && diagnostic.code > 0 && diagnostic.code === verifyCodes[fixture] &&
    diagnostic.fingerprint === fingerprint && /^[0-9a-f]{64}$/.test(fingerprint), 'leaf diagnostic');
  const events = lines.slice(8);
  const resources = roomShutdown(lines, { initial: 0, rooms: 0, connections: 0, cache: 0 }, format);
  check(lines[7] === 'event=ready url=https://localhost:' + udpPort + '/game' &&
    lines[2] === 'event=room_init rooms=0' &&
    events[0]?.startsWith('session=1 event=incoming port=' + udpPort + ' peer=') &&
    events[1] === 'event=cert_selected sha256=' + fingerprint &&
    events[2] === 'session=1 event=error' && events[3] === 'session=1 event=closed' &&
    events.length === (resources.legacyTail || resources.reclaimed ? 9 : 8) &&
    events.slice(4, -3).every(l => /^event=room_(shutdown|reclaimed) /.test(l)) &&
    /^event=drained elapsed_ms=\d+ cancelled=0$/.test(events.at(-3)) &&
    /^event=endpoint_idle elapsed_ms=\d+ timeout=false$/.test(events.at(-2)) &&
    events.at(-1) === 'event=stopped', 'single failed handshake, no application');
  return { stage: 'handshake_failure', browser: outcome, browserCause: 'undetermined', resources,
    ready: true, selectedLeaf: fingerprint, incoming: 1, accepted: 0,
    openssl: diagnostic.code, hello: 0, join: 0, newRooms: 0 };
}

export function safe(data) {
  const json = JSON.stringify(data, null, 2) + '\n';
  check(!/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|PRIVATE KEY|CLIENT_RANDOM|TRAFFIC_SECRET|self_hand|card_instance|payload|seed|peer=|https?:|\w+_id"\s*:|raw|invite|keylog/i.test(json),
    'sensitive report');
  return json;
}

export async function save(alias, data) {
  check(/^B17-[0-9a-f]{20}$/.test(alias), 'alias');
  const path = 'artifacts/b17/' + alias + '/result.json';
  const json = safe({ alias, ...data });
  await writeFile(path, json, { flag: 'wx' });
  check(isDeepStrictEqual(JSON.parse(await readFile(path, 'utf8')), JSON.parse(json)), 'readback');
}
