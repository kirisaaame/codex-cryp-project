// One cold start, uninterrupted switches in both directions, then a cancelled
// launch. Never retry or mask a failed run. All files contain aliases only.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLauncher } from '../../server/experiments/launcher.mjs';
import { roomShutdown } from '../room-shutdown.mjs';
import { check, released, safe } from './check.mjs';

const runs = new Map();
const cancel = new AbortController();
let interrupt = false;
const owner = createLauncher((alias, line) => {
  if (!runs.has(alias)) runs.set(alias, []);
  runs.get(alias).push(line);
  if (interrupt && line.startsWith('event=ready ')) cancel.abort();
});
const lifecycle = async alias => JSON.parse(await readFile('artifacts/b17/' + alias + '/lifecycle.json', 'utf8'));
const summary = [];
async function verify(run) {
  const result = await run.closed;
  const timing = result.readiness;
  check(timing.outcome === 'ready' && timing.last === 'ready' && timing.elapsed_ms <= timing.limit_ms &&
    Number.isInteger(timing.popen_ms) && Number.isInteger(timing.first_line_ms), 'startup measurements');
  const names = result.timeline.map(r => r.stage);
  const phases = ['entered', 'signal_ready', 'bind_start', 'bound', 'interrupted'];
  check(result.room_exit === 0 && phases.every((name, i) =>
    Number.isInteger(result.room_ms?.[name]) && (!i || result.room_ms[name] >= result.room_ms[phases[i - 1]])),
    'room startup and interrupt offsets');
  check(result.expected && !result.supervisorError && result.exit === 0 && !result.forced &&
    ['spawn', 'room_ready', 'ready', 'published', 'stop_requested', 'stdin_end', 'stopped', 'supervisor_exit',
      'cleanup_done'].every((name, i, all) => names.filter(s => s === name).length === 1 &&
        (!i || names.indexOf(name) > names.indexOf(all[i - 1]))), 'transition order');
  assert.deepEqual(result, await lifecycle(run.alias));
  roomShutdown(runs.get(run.alias), { initial: 1, rooms: 1, connections: 0, cache: 0 });
  await released(run);
  summary.push({ alias: run.alias, ...timing, stop_ms: result.elapsed_ms });
}

try {
  let previous;
  for (let i = 0; i < 12; i++) {
    const current = await owner.start(i % 2 ? 'forged_value' : 'duplicate_request');
    if (previous) {
      check(previous.instance !== current.instance && previous.run_id !== current.run_id, 'reused identity');
      await verify(previous);
    }
    previous = current;
  }
  await owner.stop();
  await verify(previous);
  interrupt = true;
  await assert.rejects(owner.start('duplicate_request', { signal: cancel.signal }), { name: 'AbortError' });
  const cancelled = await lifecycle([...runs.keys()].at(-1));
  check(!cancelled.published && cancelled.udpPort && !cancelled.forced && cancelled.stopped && cancelled.exit === 0 &&
    cancelled.timeline.some(t => t.stage === 'startup_cancelled'), 'startup cancellation');
  roomShutdown(runs.get(cancelled.alias), { initial: 1, rooms: 1, connections: 0, cache: 0 });
  await released(cancelled);
  console.log(safe({ cold: summary[0].alias, switched: summary.length - 1, cancelled: cancelled.alias,
    max_ready_ms: Math.max(...summary.map(s => s.elapsed_ms)), max_stop_ms: Math.max(...summary.map(s => s.stop_ms)),
    max_popen_ms: Math.max(...summary.map(s => s.popen_ms)),
    max_first_line_ms: Math.max(...summary.map(s => s.first_line_ms)) }));
} catch (e) {
  console.error('Switch failed', e.message.match(/B17-[0-9a-f]{20}/)?.[0] ?? [...runs.keys()].at(-1), e.name);
  process.exitCode = 1;
} finally { await owner.stop(); }
