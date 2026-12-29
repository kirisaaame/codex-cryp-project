// Launcher adapter only. No HTTP routes, discovery, elevated helpers or rule changes.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { uuidPattern } from '../../protocol/request.mjs';
import { addresses } from './access.mjs';
import { createLanAdmission } from './admission.mjs';

const failure = () => new Error('LAN_CHILD_UNAVAILABLE');
const valid = id => typeof id === 'string' && uuidPattern.test(id);

// The debug-only test entry never binds a LAN interface. Production callers
// must pass the identity selected by the trusted launcher, not browser data.
export async function startLanChatChild({ address, ca, quic, onJoined = () => {},
  onDeparted = () => {}, testPagePort, build = 'debug' }) {
  const test = testPagePort !== undefined;
  if (test) {
    if (address !== '127.0.0.1' || !Number.isInteger(testPagePort) || testPagePort < 1 ||
        testPagePort > 65535 || build !== 'debug') throw failure();
  } else {
    if (!addresses().some(entry => entry.address === address)) throw failure();
  }
  if (!['debug', 'release'].includes(build) || !ca || !quic?.cert || !quic.key) throw failure();
  const binary = resolve('target', build, process.platform === 'win32' ? 'sgl-room.exe' : 'sgl-room');
  const env = { ...process.env };
  delete env.SSLKEYLOGFILE;
  delete env.SGL_SESSION_DIAGNOSTICS;
  if (env.SGL_QUIC_ISOLATION !== undefined) throw failure();
  const child = spawn(binary, [test ? '--lan-chat-test' : '--lan-chat'], {
    env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  });
  const [, , , input, output] = child.stdio;
  const ready = Promise.withResolvers(), exit = Promise.withResolvers();
  let instance, admission, active, stopping = false, failed = false, killTimer;
  const bootTimer = setTimeout(fail, 10000);

  function write(message) {
    if (!input.writable || !input.write(JSON.stringify(message) + '\n')) fail();
  }

  function clear(slot) {
    if (slot !== active) return;
    active = undefined;
    slot.signal?.removeEventListener('abort', slot.abort);
    slot.reject?.(failure());
  }

  function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(bootTimer);
    admission?.close();
    if (active) clear(active);
    if (input?.writable) input.end('{"type":"stop"}\n');
    killTimer = setTimeout(() => { failed = true; child.kill('SIGKILL'); }, 6500);
  }
  function fail() {
    failed = true;
    stop();
  }
  child.on('error', fail);
  child.once('close', code => {
    if (!stopping) fail();
    clearTimeout(killTimer);
    if (!instance) ready.reject(failure());
    exit.resolve({ clean: code === 0 && !failed });
  });
  if (!input || !output) {
    fail();
    return ready.promise;
  }
  input.on('error', fail);
  output.on('error', fail);
  output.on('end', () => { if (!stopping) fail(); });

  function issue(request, signal) {
    const slot = active;
    if (!slot || stopping || signal.aborted || slot.id) throw failure();
    const { promise, resolve, reject } = Promise.withResolvers();
    const id = request.reservation_id;
    function abort() {
      if (active !== slot) return;
      clear(slot);
      if (!stopping) write({ type: 'revoke', server_instance_id: instance, reservation_id: id });
    }
    Object.assign(slot, { id, signal, abort, resolve, reject });
    signal.addEventListener('abort', abort, { once: true });
    write({ type: 'issue', ...request });
    return promise;
  }

  function reserve(host) {
    if (stopping) throw failure();
    const slot = host ? admission.reserveHost() : admission.reserveGuest();
    active = { cancel: slot.cancel };
    return slot;
  }

  function receive(message) {
    if (stopping) return;
    const { type, server_instance_id: server, reservation_id: id } = message;
    if (!instance) {
      if (type !== 'ready' || !valid(server) || message.pid !== child.pid || message.address !== address ||
          !Number.isInteger(message.port) || message.port < 1 || message.port > 65535 ||
          (!test && message.port !== 3444)) throw failure();
      instance = server;
      admission = createLanAdmission({ instance, issue });
      clearTimeout(bootTimer);
      ready.resolve(Object.freeze({
        instance, address, port: message.port, pid: child.pid,
        reserveHost: () => reserve(true), reserveGuest: () => reserve(false),
        publishedRoom: admission.publishedRoom, exited: exit.promise,
        async close() {
          stop();
          if (!(await exit.promise).clean) throw failure();
        },
      }));
      return;
    }
    if (server !== instance) throw failure();
    if (type === 'departed') {
      admission.close();
      onDeparted(message.seat);
      return;
    }
    if (!valid(id)) throw failure();
    const slot = active;
    if (type === 'joined') {
      // A late success cannot be reconciled by accepting a different reservation.
      if (id !== slot?.id || !admission.joined(message)) throw failure();
      clear(slot);
      onJoined(message);
      return;
    }
    if (type !== 'released' && type !== 'ticket') throw failure();
    if (id !== slot?.id) return; // stale ticket or confirmation of local cancellation
    if (type === 'released') {
      slot.cancel();
      return;
    }
    if (!slot.resolve || !Array.isArray(message.ticket) || message.ticket.length !== 32 ||
        !message.ticket.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) throw failure();
    slot.resolve(Uint8Array.from(message.ticket));
    message.ticket.fill(0);
    slot.resolve = slot.reject = undefined;
  }
  createInterface({ input: output }).on('line', line => {
    try { receive(JSON.parse(line)); } catch { fail(); }
  });
  write({ type: 'boot', address, page_port: testPagePort ?? 3443,
    ca: ca.toString(), cert: quic.cert.toString(), key: quic.key.toString() });
  return ready.promise;
}
