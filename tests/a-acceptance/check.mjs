import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rules, secondary } from './cases.mjs';

function requireSafe(ok) {
  if (!ok) throw new Error('Unexpected evidence shape or non-public value');
}
function closed(value, allowed) {
  requireSafe(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(k => allowed.includes(k)));
}
const pageOnly = new Set(['S6-08', 'S6-09', 'S6-15', 'S6-16']);
function sourcesFor(id) {
  if (pageOnly.has(id)) return ['page'];
  if (id === 'S7-06') return ['transport'];
  return ['page', 'transport', 'room'];
}
const ids = stage => Object.keys(rules).filter(k => k.startsWith(stage + '-'));
const dictionary = (keys, value) => Object.fromEntries(keys.map(k => [k, value(k)]));
const vocabulary = new Set(Object.values(rules).flatMap(rule => Object.values(rule))
  .filter(x => typeof x === 'string').concat(['timeout', 'unknown', 'ws_unencrypted', 'wss', 'failed', 'rejected']));

export function template(stage, commit) {
  requireSafe(['S6', 'S7'].includes(stage) && typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit));
  return { stage, commit, cases: dictionary(ids(stage), id => ({
    links: dictionary(sourcesFor(id), () => null),
    observed: dictionary(Object.keys(rules[id]), () => null),
  })) };
}

function compare(value, expected) {
  if (value == null) return 'missing';
  if (Array.isArray(expected)) {
    requireSafe(Array.isArray(value) && value.length === expected.length);
    const checks = expected.map((item, i) => compare(value[i], item));
    return checks.includes('failed') ? 'failed' : checks.includes('missing') ? 'missing' : 'ok';
  }
  if (typeof expected === 'string') requireSafe(vocabulary.has(value));
  else if (typeof expected === 'boolean') requireSafe(typeof value === 'boolean');
  else requireSafe(Number.isSafeInteger(value) && value >= 0 && value <= 2 ** 32 - 1);
  const matches = typeof expected === 'function' ? expected(value) : value === expected;
  return matches ? 'ok' : 'failed';
}

// The three sources independently transcribe the same local [run, observation] alias pair.
// For a failed handshake the second number labels the trial, never a fictitious connection.
function inspect(id, entry) {
  const failed = [], missing = [];
  const rule = rules[id];
  const sources = sourcesFor(id);
  closed(entry, ['links', 'observed']);
  const { links = {}, observed = {} } = entry;
  closed(links, sources);
  closed(observed, Object.keys(rule));
  const keys = new Set();
  for (const name of sources) {
    const link = links[name];
    if (link == null) { missing.push(name); continue; }
    requireSafe(Array.isArray(link) && link.length === 2
      && link.every(n => Number.isInteger(n) && n > 0 && n <= 999999));
    keys.add(link.join('/'));
  }
  if (keys.size > 1) failed.push('correlation');
  let populated = keys.size > 0;
  for (const [key, expected] of Object.entries(rule)) {
    const result = compare(observed[key], expected);
    if (observed[key] != null) populated = true;
    if (result === 'failed') failed.push(key);
    if (result === 'missing') missing.push(key);
  }
  const status = failed.length ? 'failed' : !populated ? 'pending' : missing.length ? 'incomplete' : 'matched';
  return { id, priority: secondary.has(id) ? 'P1' : 'P0', status, failed, missing };
}

export function check(report) {
  closed(report, ['stage', 'commit', 'cases']);
  const { stage, commit, cases } = report;
  const baseline = template(stage, commit);
  closed(cases, ids(stage));
  const rows = ids(stage).map(id => inspect(id, cases[id] === undefined ? baseline.cases[id] : cases[id]));
  // Separate certificate trials and distinct commands within the forged-value control.
  if (stage === 'S7') {
    const certRuns = new Set(), requests = new Set();
    let forgedRun;
    for (const row of rows) {
      if (row.status !== 'matched') continue;
      const cert = ['S7-02', 'S7-03'].includes(row.id);
      if (!cert && !['S7-11', 'S7-12', 'S7-13', 'S7-14'].includes(row.id)) continue;
      const [run, observation] = cases[row.id].links.page;
      if (!cert) forgedRun ??= run;
      if (certRuns.has(run) || (!cert && (forgedRun !== run || requests.has(observation)))) {
        row.status = 'failed';
        row.failed.push('isolation');
      }
      if (cert) certRuns.add(run);
      else requests.add(observation);
    }
  }
  const totals = dictionary(['matched', 'failed', 'incomplete', 'pending'],
    status => rows.filter(x => x.status === status).length);
  return { stage, commit, totals, rows,
    p0Matched: rows.every(r => r.priority === 'P1' || r.status === 'matched') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [mode, source, revision, ...rest] = process.argv.slice(2);
    requireSafe(!rest.length);
    if (mode === 'template') {
      console.log(JSON.stringify(template(source, revision), null, 2));
    } else {
      requireSafe(mode === 'check' && source && revision === undefined);
      const result = check(JSON.parse(readFileSync(source, 'utf8').replace(/^\uFEFF/, '')));
      console.log(JSON.stringify(result, null, 2));
      if (!result.p0Matched) process.exitCode = 1;
    }
  } catch {
    // Never echo supplied keys, values, paths or parser diagnostics.
    console.error('Invalid input. Use template <S6|S7> <commit> or check <report.json>.');
    process.exitCode = 2;
  }
}
