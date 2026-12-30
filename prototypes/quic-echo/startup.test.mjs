import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createLauncher } from './isolation.mjs';

// Exercise the actual launcher, including lifecycle cleanup and publication.
function harness(script) {
  const events = [];
  const launcher = createLauncher({
    onEvent: e => events.push(e), timeoutMs: 120,
    spawnRust(_, [, , page, , scenario, run]) {
      const child = Object.assign(new EventEmitter(), {
        pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null,
      });
      function end(code) {
        if (child.exitCode !== null) return;
        child.exitCode = code;
        child.stdout.end();
        child.emit('close', code);
      }
      child.stdin.on('finish', () => {
        if (!child.stdout.writableEnded) child.stdout.write('event=stopped\n');
        end(0);
      });
      const lines = [
        'event=room_ready scenario=normal experiment_run=none', 'event=room_ready rooms=0',
        'event=isolation run_id=' + run + ' scenario=' + scenario + ' fixture=trusted page_port=' + page + ' udp_port=5000',
        'event=instance server_instance_id=' + randomUUID(),
        'event=ready url=https://localhost:5000/game',
      ];
      setImmediate(() => {
        const output = script(lines);
        if (output) child.stdout.write(output.join('\n') + '\n');
        else end(1);
      });
      return child;
    },
  });
  return { launcher, count: name => events.filter(e => e.event === name).length };
}

for (const [name, script] of Object.entries({
  'room signals only, timeout': l => l.slice(0, 2),
  'current ordinary CLI instead of isolation': l => [
    'event=room_config scenario=normal experiment_run=none fixture=none',
    'event=room_init rooms=0', 'event=room_ready port=5000 scenario=normal experiment_run=none',
    ...l.slice(3),
  ],
  'mixed ordinary and isolation binding': l => [
    'event=room_ready port=5000 scenario=normal experiment_run=none', ...l,
  ],
  'legacy listener instead of isolation': l => ['event=room_listen port=5000', ...l.slice(3)],
  'missing cert': l => [...l.slice(0, 2), 'event=startup_error reason=certificate_io', ...l.slice(2)],
  'early exit': () => null,
  'wrong run': l => l.map(s => s.replace('run_id=', 'run_id=stale')),
  'wrong scenario': l => l.map(s => s.replace('scenario=normal', 'scenario=forged_value')),
  'wrong fixture': l => l.map(s => s.replace('fixture=trusted', 'fixture=hostname')),
  'wrong origin': l => l.map(s => s.replace('page_port=', 'page_port=1')),
  'wrong dynamic UDP': l => l.map(s => s.replace('udp_port=5000', 'udp_port=5001')),
  'zero UDP': l => l.map(s => s.replaceAll('5000', '0')),
  'wrong path': l => l.map(s => s.replace('/game', '/other')),
  'no instance': l => l.filter((_, i) => i !== 3),
  'late isolation': l => [l[3], ...l],
  'early ready': l => [l[4], ...l],
  'duplicate ready': l => [...l, l[4]],
  'stopped before publication': l => [...l, 'event=stopped'],
})) {
  test('no endpoint on ' + name, async t => {
    const { launcher, count } = harness(script);
    t.after(() => launcher.stop());
    await assert.rejects(launcher.start('normal'), name.includes('timeout') ? /超时/ : /启动|退出/);
    assert.equal(count('running'), 0);
    assert.equal(count('closed'), 1);
  });
}

test('publish once, reject stale instance on next child and mismatched fixed port', async t => {
  let previous;
  const { launcher, count } = harness(l => {
    previous ??= l[3];
    l[3] = previous;
    return l;
  });
  t.after(() => launcher.stop());
  const first = await launcher.start('normal');
  assert.equal(first.udpPort, 5000);
  await assert.rejects(launcher.start('normal'), /不匹配/);
  await assert.rejects(launcher.start('normal', { udpPort: 5001 }), /不匹配/);
  assert.equal(count('running'), 1);
  assert.equal(count('closed'), 3);
});
