// Consume a complete, single-instance pipe. Never pair records across
// restarts or use a missing reclaim line as the signal to enter legacy mode.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function roomFormat(cwd = '.') {
  const source = readFileSync(join(cwd, 'crates/sgl-room/src/service.rs'), 'utf8');
  if (source.includes('event=room_reclaimed ')) return 'paired';
  if (source.includes('event=room_shutdown rooms={total} connections={closed}')) return 'legacy';
  throw new Error('Unknown room shutdown contract');
}

const zero = 'event=room_shutdown rooms=0 connections=0';
const cleared = 'event=room_reclaimed rooms=0 bindings=0 cache_entries=0 ai_tasks=0';
const shape = /^event=room_shutdown rooms=(\d+) connections=(\d+) bindings=(\d+) cache_entries=(\d+) ai_tasks=(\d+)$/;

export function roomShutdown(lines, { initial, rooms, connections, cache, ai = 0 }, format = roomFormat()) {
  const check = (ok, field) => {
    if (!ok) throw new Error('Room evidence: ' + field);
  };
  const rows = lines.filter(l => /^event=room_(?:init|shutdown|reclaimed)/.test(l));
  check(rows[0] === 'event=room_init rooms=' + initial, 'initial rooms');
  const prefix = 'event=room_shutdown rooms=' + rooms + ' connections=' + connections;
  const init = { rooms: initial };
  if (format === 'legacy') {
    // Pre-#23 Actor::run performs a second empty cleanup on loop exit.
    // Preserve this known extra line explicitly; it supplies no resource counts.
    check(rows[1] === prefix && (rows.length === 2 || (rows.length === 3 && rows[2] === zero)), 'legacy stop');
    return { format, init, shutdown: { rooms, connections }, legacyTail: rows.length === 3, reclaimed: null };
  }
  check(format === 'paired' && rows.length === 3 && rows[2] === cleared, 'one ordered pair with zero residue');
  const match = shape.exec(rows[1]);
  check(match && match.slice(1).every(v => Number.isSafeInteger(+v) && String(+v) === v), 'field order or count');
  const entries = Number(match[4]);
  check(rows[1] === prefix + ' bindings=' + connections + ' cache_entries=' + entries + ' ai_tasks=' + ai,
    'rooms, connections, bindings or tasks');
  check(cache === 'positive' ? entries > 0 : entries === cache, 'cache entries');
  return { format, init, shutdown: { rooms, connections, bindings: connections, cache_entries: entries, ai_tasks: ai },
    reclaimed: { rooms: 0, bindings: 0, cache_entries: 0, ai_tasks: 0 } };
}
