import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { readiness, limitMs } from '../server/experiments/readiness.mjs';
import { supervisorReader } from '../server/experiments/supervisor.mjs';
import { checkStartup } from './s7/check.mjs';
import { expectStartupFailure, failureAlias } from './s7/startup-failure.mjs';

test('no-stdout fixture timeout preserves the error and never borrows a prior alias', async () => {
  const previous = 'B17-11111111111111111111';
  const actual = 'B17-22222222222222222222';
  for (const [message, expected] of [
    ['隔离启动超时 ' + actual, actual], ['隔离启动超时', 'unknown'],
    ['unrelated ' + previous, 'unknown'],
  ]) {
    const error = Object.assign(new Error(message), { code: 'ROOM_READY_TIMEOUT' });
    let stops = 0;
    const probe = { start: async () => { throw error; }, stop: async () => { stops++; } };
    await assert.rejects(expectStartupFailure(probe, 'certificate_io', { lines: [] }, assert.fail), e => e === error);
    assert.equal(failureAlias(error, previous), expected);
    assert.equal(stops, 1);
  }
});

test('an expected fixture error must match this probe and its exact reason', async () => {
  const alias = 'B17-33333333333333333333';
  const failure = Object.assign(new Error('隔离启动或运行失败 ' + alias), { alias });
  const probe = { start: async () => { throw failure; }, stop: async () => {} };
  const lines = ['pid', 'config', 'init', 'event=startup_error reason=certificate_io'];
  const life = async () => ({ alias, readiness: { outcome: 'failed', last: 'certificate_io' }, exit: 1,
    published: false, forced: false, stopped: false });
  await assert.rejects(expectStartupFailure(probe, 'certificate_io', { lines }, assert.fail), e => e === failure);
  await assert.rejects(expectStartupFailure(probe, 'certificate_io',
    { alias: 'B17-44444444444444444444', lines }, assert.fail), e => e === failure);
  await assert.rejects(expectStartupFailure(probe, 'key_mismatch', { alias, lines }, life), /startup class/);
  assert.equal(await expectStartupFailure(probe, 'certificate_io', { alias, lines }, life), alias);
});

// Only the child program is substituted. The supervisor, hidden console,
// ownership checks, cancellation pipe and Windows Ctrl+C are real.
function registrationProbe(mode) {
  const probe = String.raw`
import runpy, subprocess, sys
program = """
import signal, sys, time
signal.signal(signal.SIGINT, signal.SIG_DFL)
time.sleep(0.95)
if sys.argv[1] == 'delayed':
    signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
    print('room_phase=signal_ready 950', file=sys.stderr, flush=True)
else:
    print('room_phase=signal_ready invalid', file=sys.stderr, flush=True)
for _ in range(500):
    time.sleep(0.01)
sys.exit(2)
"""
spawn = subprocess.Popen
subprocess.Popen = lambda args, **kw: spawn([sys.executable, "-I", "-S", "-u", "-c", program, sys.argv[1]], **kw)
runpy.run_path("tests/s6/ctrl_c.py")
`;
  const result = spawnSync('python', ['-I', '-S', '-u', '-c', probe, mode], {
    windowsHide: true, encoding: 'utf8', timeout: 10000, input: '1',
    env: { ...process.env, SGL_QUIC_ISOLATION: 'test' },
  });
  assert.ifError(result.error);
  return result;
}

test('Windows PID cancellation waits beyond 500 ms for a registered handler',
  { skip: process.platform !== 'win32' }, () => {
    const result = registrationProbe('delayed');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /waiting_signal[\s\S]+room_phase=signal_ready 950[\s\S]+sent_interrupt[\s\S]+room_exit 0/);
    assert.doesNotMatch(result.stdout + result.stderr, /signal_unconfirmed|stop_timeout|forced/);
  });

test('Windows absent registration exhausts the stop budget without sending Ctrl+C',
  { skip: process.platform !== 'win32' }, () => {
    const result = registrationProbe('missing');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /waiting_signal[\s\S]+signal_unconfirmed[\s\S]+stop_timeout[\s\S]+room_exit 1/);
    assert.doesNotMatch(result.stderr, /sent_interrupt|interrupt_failed/);
    assert.match(result.stdout, /event=forced/);
  });

test('Windows supervisor preserves high-bit room status separately from its own exit',
  { skip: process.platform !== 'win32' }, () => {
    // Simulate a room which already exited. No console signal or real room
    // required. The Python supervisor and its Windows process exit are real.
    const probe = `
import io, runpy, subprocess, sys
from unittest.mock import MagicMock
room = MagicMock()
room.pid = 1
room.stdout = io.BytesIO()
room.stderr = io.BytesIO(b"unrecognized diagnostic\\n")
room.wait.return_value = room.poll.return_value = int(sys.argv[1])
room.__enter__.return_value = room
subprocess.Popen = lambda *a, **kw: room
runpy.run_path("tests/s6/ctrl_c.py")
`;
    for (const status of [0, 1, 0xc000013a, 0xffffffff]) {
      const result = spawnSync('python', ['-I', '-S', '-u', '-c', probe, String(status)], {
        windowsHide: true, encoding: 'utf8', timeout: 8000, input: '1',
        env: { ...process.env, SGL_QUIC_ISOLATION: 'test' },
      });
      assert.ifError(result.error);
      assert.notEqual(result.status, null);
      assert.equal(result.status >>> 0, status);
      assert.ok(result.stderr.includes('supervisor=room_exit ' + status + '\n') ||
        result.stderr.includes('supervisor=room_exit ' + status + '\r\n'));
      assert.doesNotMatch(result.stderr, /OverflowError|unrecognized diagnostic/);
    }
  });

test('no room is created on EOF or a malformed startup permit', () => {
  for (const input of ['', '0']) {
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      ['-I', '-S', '-u', 'tests/s6/ctrl_c.py'], {
        windowsHide: true, encoding: 'utf8', timeout: 8000, input,
        env: { ...process.env, SGL_QUIC_ISOLATION: 'test' },
      });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^supervisor=entered\r?\nsupervisor=prepared \d+\r?\nsupervisor=spawn_skipped\r?\n$/);
  }
});

test('supervisor diagnostic parser only grants once and never stores unexpected details', () => {
  const report = { readiness: {} }, marks = [];
  let permits = 0;
  const read = supervisorReader(report, s => marks.push(s), () => 8150, () => { permits++; });
  for (const line of ['supervisor=prepared 25', 'supervisor=prepared 33',
    'supervisor=interrupt_failed console_attach_failed private', 'room_phase=signal_closed 15',
    'supervisor=spawn_skipped']) read(line);
  assert.equal(permits, 1);
  assert.deepEqual(marks, ['supervisor_prepared', 'signal_closed', 'spawn_skipped']);
  assert.deepEqual(report, { readiness: { supervisor_ms: 8150, init_ms: 25 },
    supervisorError: true, room_ms: { signal_closed: 15 } });
});

test('Windows interrupt failures are distinct and never signal an unverified console',
  { skip: process.platform !== 'win32' }, () => {
    const result = spawnSync('python', ['-I', '-S', '-u', 'tests/s7/interrupt.py'], {
      windowsHide: true, encoding: 'utf8', timeout: 8000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const failures = [];
    for (const line of result.stdout.trim().split(/\r?\n/)) {
      const report = { readiness: {} };
      supervisorReader(report, stage => assert.equal(stage, 'interrupt_failed'))(line);
      failures.push(report.interrupt_failure);
    }
    assert.deepEqual(failures, ['console_attach_failed', 'console_list_failed',
      'console_members_mismatch', 'console_members_mismatch', 'console_handler_failed', 'signal_send_failed']);
  });

test('partial progress never renews the ready budget, even if stdout beats the timer', async () => {
  let now = 0;
  const marks = [];
  const gate = readiness(stage => marks.push(stage), () => now);
  now = 7900;
  gate.progress('room_spawned');
  now = 8000;
  gate.progress('room_config');
  gate.progress('ready');
  gate.fail(new Error('late exit'));
  await assert.rejects(gate.promise, /启动超时/);
  assert.deepEqual(marks, ['room_spawned', 'ready_timeout']);
  assert.deepEqual(gate.report, { limit_ms: 8000, elapsed_ms: 8000, last: 'room_spawned', outcome: 'timeout' });
});

test('a silent process times out independently of new lines', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const gate = readiness(() => {}, () => now);
  now = limitMs;
  t.mock.timers.tick(limitMs);
  await assert.rejects(gate.promise, /启动超时/);
  assert.equal(gate.report.last, 'spawn');
});

test('ready still needs to pass the next event loop turn before the deadline', async () => {
  let now = 0;
  const gate = readiness(() => {}, () => now);
  gate.progress('ready');
  now = limitMs + 1;
  await assert.rejects(gate.promise, /启动超时/);
});

test('cancellation, failure and ready stay distinct from timeout', async () => {
  for (const outcome of ['cancelled', 'failed', 'ready']) {
    const gate = readiness(() => {}, () => 0);
    gate.progress('ready');
    if (outcome === 'cancelled') gate.cancel();
    if (outcome === 'failed') gate.fail(new Error('gate mismatch'));
    if (outcome === 'failed') await assert.rejects(gate.promise, /gate mismatch/);
    else await gate.promise;
    gate.cancel();
    assert.equal(gate.report.outcome, outcome);
  }
});

test('partial bind diagnostics retain only the first port and known phase offsets without granting readiness', () => {
  const report = { readiness: { last: 'room_init' } }, stages = [];
  const read = supervisorReader(report, stage => stages.push(stage), assert.fail, assert.fail);
  for (const line of ['room_udp_port=43001', 'room_phase=v4_bound 10', 'room_phase=v6_bind_start 11',
    'room_phase=v4_bound 500', 'room_udp_port=43002', 'room_phase=unknown 12', 'room_phase=v6_bound 99 private']) read(line);
  assert.deepEqual(stages, ['v4_bound', 'v6_bind_start']);
  assert.deepEqual(report, { readiness: { last: 'room_init' }, boundUdpPort: 43001,
    room_ms: { v4_bound: 10, v6_bind_start: 11 }, supervisorError: true });
});

test('late startup observations remain relative and cannot change the timeout or grant a permit', () => {
  const readiness = { last: 'room_spawned', outcome: 'timeout', elapsed_ms: 8005 };
  const report = { readiness: { ...readiness } };
  const seen = [];
  const read = supervisorReader(report, () => {}, assert.fail, assert.fail, key => seen.push(key));
  for (const line of ['supervisor=clock popen_return 61', 'supervisor=clock entry_read 10589',
    'room_phase=entered 0', 'supervisor=clock rust_before 10587', 'supervisor=clock rust_after 10588',
    'supervisor=clock stdout_read 10591']) read(line);
  assert.deepEqual(seen, ['entry_received']);
  assert.equal(report.supervisorError, undefined);
  for (const line of ['supervisor=clock rust_before 2', 'supervisor=clock absolute 12345',
    'supervisor=clock popen_start 1799000000000', 'supervisor=clock pid_received 6',
    'supervisor=clock stdout_read 123 private']) read(line);
  assert.deepEqual(report, { readiness, room_ms: { entered: 0 }, supervisorError: true,
    startup_ms: { popen_return: 61, entry_read: 10589, rust_before: 10587, rust_after: 10588, stdout_read: 10591 } });
});

test('clock check allows concurrent delivery but detects missing, reversed and skewed observations', () => {
  const startup_ms = { popen_start: 40, rust_before: 44, popen_return: 45, pid_received: 49,
    entry_read: 46, rust_after: 47, stdout_read: 50, stdout_received: 51, entry_received: 9000 };
  const readiness = { popen_ms: 5, room_entry_ms: 1, first_line_ms: 5 };
  checkStartup({ startup_ms, readiness });
  checkStartup({ startup_ms: { ...startup_ms, entry_received: 45, stdout_received: 48 }, readiness });
  for (const change of [{ entry_read: 43 }, { rust_after: undefined }, { entry_received: 20 },
    { stdout_read: 99, stdout_received: 100 }]) {
    assert.throws(() => checkStartup({ startup_ms: { ...startup_ms, ...change }, readiness }), /clock/);
  }
  assert.throws(() => checkStartup({ startup_ms, readiness, clockSkew: true }), /clock/);
});

test('ordinary final ready measurements distinguish delayed relay and Node handling without imposing writer order', () => {
  const startup_ms = { popen_start: 12, popen_return: 15, pid_received: 16, rust_before: 21,
    rust_after: 22, entry_read: 23, entry_received: 24, stdout_read: 25, stdout_received: 25,
    prepare_start: 35, prepared: 55, ready_before: 56, ready_after: 59,
    ready_read: 57, ready_forwarded: 60, ready_received: 58 };
  const readiness = { popen_ms: 3, room_entry_ms: 8, first_line_ms: 10 };
  const verify = delta => checkStartup({ generation: 1, readiness, startup_ms: { ...startup_ms, ...delta } });
  verify({});
  verify({ ready_read: 8300, ready_forwarded: 8301, ready_received: 8300 });
  verify({ ready_received: 8300 });
  for (const delta of [{ prepared: 33 }, { ready_before: 54 }, { ready_after: 55 }, { ready_read: 52 },
    { ready_read: undefined }, { ready_forwarded: 56 }, { ready_received: 20 }]) {
    assert.throws(() => verify(delta), /final ready/);
  }
});

test('final ready diagnostics never authorize startup or replace the first observation', () => {
  const report = { readiness: { last: 'policy', outcome: 'timeout' } };
  const read = supervisorReader(report, assert.fail, assert.fail, assert.fail, assert.fail);
  for (const key of ['prepare_start', 'prepared', 'ready_before', 'ready_after', 'ready_read', 'ready_forwarded']) {
    read('supervisor=clock ' + key + ' 10');
    assert.equal(report.startup_ms[key], 10);
  }
  assert.equal(report.supervisorError, undefined);
  for (const item of ['ready_forwarded 9000', 'ready_received 0', 'ready_read 12 private', 'ready_after 1800000000000']) {
    read('supervisor=clock ' + item);
  }
  assert(report.supervisorError);
  assert.equal(report.startup_ms.ready_forwarded, 10);
  assert.equal(report.startup_ms.ready_received, undefined);
  assert.deepEqual(report.readiness, { last: 'policy', outcome: 'timeout' });
  assert.doesNotMatch(JSON.stringify(report), /private|1800000000000/);
});
