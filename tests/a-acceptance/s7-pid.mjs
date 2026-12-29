// Check the Windows PID-triggered cancellation, not the preceding ready-time cancellation.
// The caller supplies aliases printed by tests/s7/switch.mjs for one clean candidate.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function check(value, label) {
  if (!value) throw new Error(label);
}
const offset = n => Number.isSafeInteger(n) && n >= 0;

export function auditPid(aliases, read) {
  check([1, 2].includes(aliases.length) && new Set(aliases).size === aliases.length &&
    aliases.every(id => typeof id === 'string' && /^B17-[0-9a-f]{20}$/.test(id)), 'aliases');
  return aliases.map((id, index) => {
    const scenario = index ? 'duplicate_request' : 'normal';
    const r = read(id);
    check(r.alias === id && r.scenario === scenario, 'wrong instance');
    check(r.readiness?.outcome === 'cancelled' && r.readiness.limit_ms === 8000 &&
      offset(r.readiness.elapsed_ms) && r.readiness.elapsed_ms <= r.readiness.limit_ms, 'startup');
    check(r.published === false && r.forced === false && r.stopped === true &&
      r.exit === 0 && r.room_exit === 0 && !r.interrupt_failure && !r.supervisorError &&
      offset(r.elapsed_ms) && r.elapsed_ms <= 3000, 'exit');
    check(offset(r.room_ms?.signal_ready) && offset(r.room_ms.interrupted) &&
      r.room_ms.interrupted >= r.room_ms.signal_ready, 'handler');

    const events = r.timeline;
    check(Array.isArray(events) && events.every(({ stage, ms }, i) =>
      typeof stage === 'string' && offset(ms) && (!i || ms >= events[i - 1].ms)), 'timeline');
    const stages = events.map(item => item.stage);
    const invalid = ['published', 'forced', 'interrupt_failed', 'signal_unconfirmed',
      'stop_timeout', 'ready_timeout', 'spawn_skipped', 'supervisor_signal'];
    check(!invalid.some(stage => stages.includes(stage)), 'failed stage');
    function pos(stage) {
      const i = stages.indexOf(stage);
      check(i !== -1 && i === stages.lastIndexOf(stage), 'missing or duplicate stage');
      return i;
    }
    // stdout, stderr and the exit callback arrive on separate channels.
    // Only compare events whose ordering is part of the cancellation contract.
    const cancel = pos('startup_cancelled');
    const sent = pos('sent_interrupt');
    const end = pos('cleanup_done');
    check(cancel < pos('unpublished') && pos('unpublished') < pos('stdin_end') &&
      pos('stdin_end') < sent && pos('signal_ready') < sent && sent < pos('child_exit') &&
      pos('child_exit') < pos('supervisor_exit') && pos('supervisor_exit') < end &&
      pos('stopped') < end && end === stages.length - 1, 'shutdown order');
    check(pos('room_spawned') < pos('unpublished') &&
      ['room_config', 'room_init', 'room_ready', 'ready'].every(stage =>
        !stages.includes(stage) || cancel < stages.indexOf(stage)), 'not a PID cancellation');
    return { alias: id, scenario, cleanupMs: r.elapsed_ms };
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, ...aliases] = process.argv.slice(2);
  try {
    console.log(JSON.stringify(auditPid(aliases, id =>
      JSON.parse(readFileSync(join(directory, id, 'lifecycle.json'), 'utf8')))));
  } catch {
    console.error('S7 PID cancellation evidence missing or inconsistent');
    process.exitCode = 1;
  }
}
