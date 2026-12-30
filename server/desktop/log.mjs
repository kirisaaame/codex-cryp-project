import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, statSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { basename, join } from 'node:path';

const events = new Set(['start', 'certificates', 'https', 'room', 'browser', 'ready',
  'closing', 'stopped', 'failure', 'cleanup_failed']);
const runName = /^desk-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// Only completed launcher logs live here. Never scan experiments or saved exports.
export function openLog(parent) {
  mkdirSync(parent, { recursive: true });
  const old = readdirSync(parent, { withFileTypes: true })
    .filter(d => d.isDirectory() && runName.test(d.name))
    .map(d => join(parent, d.name))
    .filter(dir => {
      const files = readdirSync(dir, { withFileTypes: true });
      if (files.length !== 1 || files[0].name !== 'events.jsonl' || !files[0].isFile()) return false;
      const path = join(dir, files[0].name);
      if (statSync(path).size > 8192) return false;
      const last = readFileSync(path, 'utf8').trimEnd().split('\n').at(-1);
      try {
        const end = JSON.parse(last);
        return end.event === 'stopped' && end.run_id === basename(dir);
      } catch { return false; }
    })
    .map(dir => ({ dir, time: statSync(dir).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  for (const { dir, time } of old.slice(19)) {
    if (Date.now() - time < 86400000) continue;
    unlinkSync(join(dir, 'events.jsonl'));
    rmdirSync(dir);
  }
  const run_id = 'desk-' + randomUUID();
  const dir = join(parent, run_id);
  mkdirSync(dir);
  const file = join(dir, 'events.jsonl');
  const start = performance.now();
  let seq = 0, size = 0;
  function record(event) {
    if (!events.has(event)) throw new Error('Unknown launcher event');
    if (seq && statSync(file).size !== size) throw new Error('Log interrupted');
    const line = JSON.stringify({ run_id, seq, event, elapsed_ms: Math.ceil(performance.now() - start) }) + '\n';
    appendFileSync(file, line, { flag: seq ? 'a' : 'wx' });
    size += Buffer.byteLength(line);
    seq++;
  }
  record('start');
  return { run_id, record };
}
