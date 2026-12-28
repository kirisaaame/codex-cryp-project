// A-14: generate a schedule, never fabricated latency or security results.
// The service/client adapters supply paired same-process monotonic timestamps in microseconds.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { headers, summarize } from './summary.mjs';

function requireRow(ok, message) {
  if (!ok) throw new Error(message);
}
const uint = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => uint(n) && n > 0;
const results = new Set(['applied', 'duplicate', 'rejected', 'timeout', 'incomplete',
  'RATE_LIMITED', 'ROUND_MISMATCH', 'COMMAND_ID_CONFLICT', 'SERVER_BUSY']);
const certErrors = new Set(['cert_untrusted', 'cert_hostname', 'timeout', 'unreachable', 'other', 'connected']);
const idPattern = /^a14-[0-9a-f]{16}$/;

export function* schedule(run) {
  requireRow(typeof run === 'string' && idPattern.test(run), 'Bad run alias');
  for (let round = 1; round <= 5; round++) {
    for (let i = 1; i <= 1100; i++) {
      yield { run, round, type: 'play', index: i, warmup: i <= 100 };
    }
    for (let i = 1; i <= 100; i++) yield { run, round, type: 'certificate', index: i };
    for (let i = 1; i <= 1000; i++) {
      for (const type of ['unique', 'duplicate']) yield { run, round, type, index: i };
    }
  }
}

const timed = ['start_us', 'end_us'];
const extra = {
  play: [...timed, 'command', 'result'],
  certificate: [...timed, 'client', 'fixture', 'fresh', 'error'],
  unique: ['command', 'session', 'intent', 'result', 'before', 'after', 'viewBefore', 'viewAfter'],
};
extra.duplicate = [...extra.unique, 'original'];

// Input is append-only. Never resample a single failed observation or discard an anomaly.
export function convert(run, lines) {
  const csv = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]]));
  const expected = schedule(run);
  const commands = new Set(), offsets = new Map(), problems = [];
  let first, client, fixture, previousRevision;
  let line = 0;
  for (const raw of lines) {
    line++;
    const plan = expected.next().value;
    requireRow(plan && raw && typeof raw === 'object' && !Array.isArray(raw), 'Unexpected sample');
    const { round, type, index } = plan;
    const fields = [...Object.keys(plan), ...extra[type]];
    requireRow(Object.entries(plan).every(([k, v]) => raw[k] === v)
      && Object.keys(raw).length === fields.length && fields.every(k => Object.hasOwn(raw, k)), 'Schedule mismatch');
    const row = [run, round, index];
    const problem = reason => problems.push({ line, round, type, index, reason });
    if (type === 'play' || type === 'certificate') {
      const { start_us: start, end_us: end } = raw;
      const clock = round + '/' + type;
      requireRow(uint(start) && uint(end) && end >= start && start >= (offsets.get(clock) ?? 0),
        'Invalid monotonic clock');
      offsets.set(clock, end);
      if (type === 'certificate') {
        requireRow(['native', 'browser'].includes(raw.client) && positive(raw.fixture)
          && typeof raw.fresh === 'boolean' && certErrors.has(raw.error), 'Invalid certificate observation');
        client ??= raw.client;
        fixture ??= raw.fixture;
        if (!raw.fresh || raw.client !== client || raw.fixture !== fixture) problem('certificate_control');
        if (raw.error !== 'cert_untrusted') problem(raw.error);
        csv.certificate_latency.push([...row, 'cert_untrusted', raw.error, start, end - start]);
        continue;
      }
      if (raw.result !== 'applied') problem('play_failed');
      csv.play_latency.push([...row, plan.warmup, raw.command, raw.result, start, end - start]);
    }
    requireRow(typeof raw.command === 'string' && /^Q[1-9]\d{0,8}$/.test(raw.command)
      && results.has(raw.result), 'Invalid command or outcome');
    if (type !== 'duplicate') {
      requireRow(!commands.has(raw.command), 'Reused unique command');
      commands.add(raw.command);
    }
    if (type === 'play') continue;
    const { before, after, viewBefore, viewAfter, session, intent } = raw;
    requireRow([before, after].every(uint) && [viewBefore, viewAfter, session, intent].every(positive),
      'Missing state or identity observations');
    const changed = before !== after || viewBefore !== viewAfter;
    if (type === 'unique') {
      first = raw;
      if (index > 1 && before < previousRevision) problem('revision_rollback');
      if (raw.result !== 'applied' || after !== before + 1 || viewBefore === viewAfter) problem('unique_failed');
    } else {
      requireRow(['applied', 'rejected', 'noop', null].includes(raw.original), 'Invalid original result');
      requireRow(first.command === raw.command && first.session === session && first.intent === intent,
        'Duplicate changed command, session or payload');
      if (first.after !== before || first.viewAfter !== viewBefore) problem('reset_between_pair');
      if (changed || raw.result !== 'duplicate' || raw.original !== 'applied') problem('duplicate_failed');
      previousRevision = after;
    }
    csv.dedup.push([...row, raw.command, type, raw.result, raw.original ?? '', before, after,
      type === 'duplicate' && changed]);
  }
  requireRow(expected.next().done, 'Incomplete run');
  const files = Object.fromEntries(Object.entries(csv).map(([k, [head, ...body]]) =>
    [k, [head, ...body.map(r => r.join(','))].join('\n') + '\n']));
  return { files, problems, client };
}

function prepare() {
  const run = 'a14-' + randomUUID().replaceAll('-', '').slice(0, 16);
  const dir = join('artifacts', 'a-performance', run);
  const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
  const version = tool => {
    try {
      const v = execFileSync(tool, ['--version'], { encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
      return v.match(/^(?:rustc|cargo) (\d+\.\d+\.\d+)/)?.[1] ?? null;
    } catch { return null; }
  };
  const plan = {
    run, created: new Date().toISOString(), commit: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain'),
    platform: platform(), osRelease: release(), cpu: cpus()[0]?.model, memoryBytes: totalmem(), node: process.version,
    rustc: version('rustc'), cargo: version('cargo'),
    cargoLock: digest('Cargo.lock'), npmLock: digest('package-lock.json'), fixture: digest('tests/fixtures/F-NORMAL.json'),
    required: { build: 'release', servers: 1, clients: 2, loopback: true, logLevel: 'info',
      play: 'decoded_to_decision', certificate: 'connect_to_verified_rejection_and_close',
      clock: 'monotonic_us', certificateCase: 'cert_untrusted', warmups: 100, rounds: 5 },
  };
  mkdirSync(join('artifacts', 'a-performance'), { recursive: true });
  mkdirSync(dir);
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n', { flag: 'wx' });
  writeFileSync(join(dir, 'schedule.jsonl'), Array.from(schedule(run), x => JSON.stringify(x)).join('\n') + '\n',
    { flag: 'wx' });
  console.log(dir);
}

export function collect(dir) {
  requireRow(!['invalid', 'samples'].some(d => existsSync(join(dir, d))), 'Run already collected');
  const source = name => readFileSync(join(dir, name), 'utf8').replace(/^\uFEFF/, '');
  const plan = JSON.parse(source('plan.json'));
  const lines = source('observations.jsonl').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const { files, problems, client } = convert(plan.run, lines.map(s => JSON.parse(s)));
  const result = { run: plan.run, client, problems, samplesValid: false };
  if (!problems.length) {
    result.statistics = summarize(files);
    result.samplesValid = result.statistics.valid;
  }
  // An anomalous run remains auditable and cannot masquerade as a clean CSV set.
  const dest = join(dir, result.samplesValid ? 'samples' : 'invalid');
  mkdirSync(dest);
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dest, name + '.csv'), data, { flag: 'wx' });
  writeFileSync(join(dest, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [, , mode, dir] = process.argv;
    if (mode === 'plan' && process.argv.length === 3) prepare();
    else if (mode === 'collect' && process.argv.length === 4) {
      const result = collect(dir);
      console.log(JSON.stringify({ samplesValid: result.samplesValid, problems: result.problems.length }));
      if (!result.samplesValid) process.exitCode = 1;
    } else throw new Error();
  } catch {
    console.error('Expected plan or collect <directory>. Check input order, aliases, timing and existing outputs.');
    process.exitCode = 2;
  }
}
