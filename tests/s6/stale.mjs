// Two complete Firefox runs. Never borrow a connection or retry a failed run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { checkPagePair } from '../a-acceptance/page-pair.mjs';
import { revision } from '../s5/evidence.mjs';
import { released } from '../s7/check.mjs';

const candidate = revision('.');
assert.equal(candidate.dirty, false, 'page-pair requires a clean candidate');

function round(mode) {
  const args = ['tests/s6/page.mjs', '.'];
  if (mode === 'held') args.push('--hold-stale');
  const result = spawnSync(process.execPath, args, { windowsHide: true, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'] });
  assert.ifError(result.error);
  assert.equal(result.status, 0, mode + ' stale invitation failed');
  const { run } = JSON.parse(result.stdout);
  assert.match(run, /^B163-[a-f0-9]{20}$/);
  const report = JSON.parse(readFileSync('artifacts/b163/' + run + '/report.json', 'utf8'));
  assert.equal(report.run, run);
  assert.equal(report.staleMode, mode);
  const c3 = report.result.sessions.find(s => s.alias === 'C3');
  assert.deepEqual(c3.messages.map(m => m.action), ['Hello', 'JoinRoom']);
  const steps = c3.steps;
  const ordered = ['fin_pending', 'fin', 'disconnected', 'udp', 'closed'];
  assert(ordered.every((s, i) => steps.includes(s) && steps.indexOf(s) === steps.lastIndexOf(s) &&
    (!i || steps.indexOf(s) > steps.indexOf(ordered[i - 1]))));
  assert(!steps.includes('drain_limit'));
  console.log(JSON.stringify({ run, mode, steps }));
  return report;
}

const reports = [];
for (const mode of ['closed', 'held']) {
  reports.push(round(mode));
  await released({ tcpPort: 3000, udpPort: 4433 });
}
console.log(JSON.stringify(checkPagePair(candidate.commit, reports)));
