// S7-18 archive cross-check. Never print raw report fields or user data.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';

const expected = [
  ['normal', 'state_commit', 'passed', 'applied', []],
  ['cert_untrusted', 'connection_failed', 'rejected', 'failed', ['certificate_verify', 'key_exchange', 'key_derive']],
  ['duplicate_request', 'dedup', 'info', 'duplicate', ['rule_check', 'state_commit']],
  ['forged_value', 'decode', 'rejected', 'rejected', ['authorize', 'dedup', 'rule_check', 'state_commit']],
];
const aliasPattern = /^B17-[a-f0-9]{20}$/;
const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');

function requireEvidence(ok) {
  if (!ok) throw new Error('Incomplete or inconsistent S7 review');
}

export function verifyReview(commit, first, review, load) {
  const candidate = { commit, dirty: false };
  requireEvidence(/^[a-f0-9]{40}$/.test(commit) && aliasPattern.test(first));
  const { rows, firefox } = review;
  requireEvidence(equal(review, { candidate, firefox, rows }) && /^\d+\.\d+(?:\.\d+)?$/.test(firefox));
  requireEvidence(Array.isArray(rows) && rows.length === expected.length && rows[0].alias === first);
  const aliases = new Set(), images = new Set();
  for (const [i, [scenario, key, outcome, status, waiting]] of expected.entries()) {
    const cert = scenario === 'cert_untrusted';
    const { alias, screenshot_sha256: hash } = rows[i];
    requireEvidence(typeof alias === 'string' && aliasPattern.test(alias) && !aliases.has(alias));
    requireEvidence(typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) && !images.has(hash));
    requireEvidence(equal(rows[i], {
      alias, scenario, key, outcome, status, waiting, missingRejected: true, screenshot_sha256: hash,
      source: cert ? 'client_runtime' : 'server_runtime', teaching: cert ? [] : ['transport_protect'],
    }));
    aliases.add(alias);
    images.add(hash);
    const { report, life, image } = load(alias);
    requireEvidence(report.alias === alias && equal(report.candidate, candidate) && equal(report.lifecycle, life));
    requireEvidence(life.alias === alias && life.scenario === scenario && life.published === true &&
      life.expected === true && life.stopped === true && life.forced === false &&
      life.room_exit === 0 && life.exit === 0 && Number.isSafeInteger(life.elapsed_ms) &&
      life.elapsed_ms >= 0 && life.elapsed_ms <= 3000);
    const { readiness, room_ms: times } = life;
    requireEvidence(readiness.outcome === 'ready' && readiness.limit_ms === 8000 &&
      Number.isSafeInteger(readiness.elapsed_ms) && readiness.elapsed_ms >= 0 && readiness.elapsed_ms <= 8000);
    const stages = ['entered', 'signal_ready', 'bind_start', 'bound', 'interrupted'].map(k => times[k]);
    requireEvidence(stages.every((v, i) => Number.isSafeInteger(v) && v >= (i ? stages[i - 1] : 0)));
    requireEvidence(image.subarray(0, 8).equals(pngHeader) && createHash('sha256').update(image).digest('hex') === hash);
  }
  return { candidate, first, verified: aliases.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , commit, root, first] = process.argv;
  try {
    requireEvidence(process.argv.length === 5 && aliasPattern.test(first));
    const json = (alias, file) => JSON.parse(readFileSync(join(root, alias, file), 'utf8'));
    const result = verifyReview(commit, first, json(first, 'review.json'), alias => ({
      report: json(alias, 'result.json'), life: json(alias, 'lifecycle.json'),
      image: readFileSync(join(root, alias, 'nodes.png')),
    }));
    console.log(JSON.stringify(result));
  } catch {
    console.error('S7 archive verification failed. Check four clean, paired reports and screenshots.');
    process.exitCode = 1;
  }
}
