// Audit archived S7 runs independently of the launcher. Never print raw evidence.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const stages = ['trusted', 'cert_untrusted', 'cert_hostname', 'expired', 'future', 'unreachable',
  'recovered', 'corrupt', 'mismatch', 'switch', 'abnormal', 'ordinary', 'duplicate', 'forged', 'rules', 'control'];
const zeros = { rooms: 0, bindings: 0, cache_entries: 0, ai_tasks: 0 };
function check(ok, label) {
  if (!ok) throw new Error(label);
}

export function auditRooms(commit, format, alias, read) {
  check(/^[a-f0-9]{40}$/.test(commit) && ['legacy', 'paired'].includes(format), 'candidate');
  const candidate = { commit, dirty: false };
  function load(id, file) {
    check(typeof id === 'string' && /^B17-[a-f0-9]{20}$/.test(id), 'alias');
    const obj = read(id, file);
    check(isDeepStrictEqual(obj.candidate, candidate), 'mixed candidates');
    return obj;
  }
  const normal = load(alias, 'result');
  const suite = load(normal.suite, 'suite');
  check(suite.defaultRoomAlias === alias && suite.controlAlias === normal.suite, 'suite link');
  check(isDeepStrictEqual(suite.results.map(row => row.stage), stages), 'suite stages');
  const ids = [alias, ...suite.results.map(row => row.alias), suite.results.find(row => row.stage === 'switch').interrupted];
  check(ids.every(id => typeof id === 'string' && /^B17-[a-f0-9]{20}$/.test(id)) &&
    new Set(ids).size === ids.length, 'reused alias');
  function room(obj, id, label, clients, entries) {
    check(obj.alias === id && obj.label === label, 'report identity');
    if (label !== 'default_room') {
      const life = obj.lifecycle;
      check(life.alias === id && life.published === true && life.stopped === true && life.forced === false && life.exit === 0 &&
        life.expected === true, 'process exit');
    }
    const r = obj.data.resources;
    const expected = { rooms: 1, connections: clients };
    check(r.format === format && r.init.rooms === 0, 'resource format');
    if (format === 'paired') {
      Object.assign(expected, { bindings: clients, cache_entries: entries, ai_tasks: 0 });
      check(isDeepStrictEqual(r.reclaimed, zeros), 'residual resources');
    } else check(r.reclaimed === null, 'unexpected recovery claim');
    check(isDeepStrictEqual(r.shutdown, expected), 'shutdown counts');
  }
  check(Number.isSafeInteger(normal.elapsed_ms) && normal.elapsed_ms >= 0 && normal.elapsed_ms <= 3000, 'exit time');
  room(normal, alias, 'default_room', 2, 4);
  const control = suite.results.find(row => row.stage === 'control').alias;
  const probe = suite.results.find(row => row.stage === 'ordinary').alias;
  check(control === normal.suite, 'control link');
  room(load(control, 'result'), control, 'control', 2, 4);
  room(load(probe, 'result'), probe, 'ordinary', 1, 0);
  return { normal: alias, control, probe, format, recoveryChecked: format === 'paired', exitMs: normal.elapsed_ms };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [commit, format, directory, alias] = process.argv.slice(2);
  try {
    const report = auditRooms(commit, format, alias, (id, name) =>
      JSON.parse(readFileSync(join(directory, id, name + '.json'), 'utf8')));
    console.log(JSON.stringify(report));
  } catch {
    console.error('S7 parallel room evidence missing or inconsistent');
    process.exitCode = 1;
  }
}
