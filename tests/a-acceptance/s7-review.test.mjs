import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyReview } from './s7-review.mjs';

function fixture() {
  const candidate = { commit: '1'.repeat(40), dirty: false };
  const files = new Map();
  const rows = [
    ['normal', 'state_commit', 'passed', 'applied', []],
    ['cert_untrusted', 'connection_failed', 'rejected', 'failed', ['certificate_verify', 'key_exchange', 'key_derive']],
    ['duplicate_request', 'dedup', 'info', 'duplicate', ['rule_check', 'state_commit']],
    ['forged_value', 'decode', 'rejected', 'rejected', ['authorize', 'dedup', 'rule_check', 'state_commit']],
  ].map(([scenario, key, outcome, status, waiting], i) => {
    const alias = 'B17-' + String(i).padStart(20, '0');
    const image = Buffer.from('89504e470d0a1a0a0' + i, 'hex');
    const life = { alias, scenario, expected: true, published: true, stopped: true, forced: false,
      room_exit: 0, exit: 0, elapsed_ms: 20, readiness: { limit_ms: 8000, elapsed_ms: 104, outcome: 'ready' },
      room_ms: { entered: 0, signal_ready: 1, bind_start: 1, bound: 30, interrupted: 315 } };
    const report = structuredClone({ alias, candidate, lifecycle: life });
    files.set(alias, { report, life, image });
    return { alias, scenario, key, outcome, status, waiting, missingRejected: true,
      screenshot_sha256: createHash('sha256').update(image).digest('hex'),
      source: i === 1 ? 'client_runtime' : 'server_runtime', teaching: i === 1 ? [] : ['transport_protect'] };
  });
  const review = { candidate, firefox: '142.0.1', rows };
  const first = rows[0].alias;
  return { rows, review, file: files.get(first), run: () => verifyReview(candidate.commit, first, review, id => files.get(id)) };
}

test('four distinct paired reports', () => assert.equal(fixture().run().verified, 4));
for (const [name, mutate] of Object.entries({
  missing: x => x.rows.pop(),
  extra: x => { x.rows[0].raw = 'unexpected'; },
  teaching: x => { x.rows[3].source = 'teaching_model'; },
  reused: x => { x.rows[3].alias = x.rows[2].alias; },
  negative: x => { x.rows[1].missingRejected = false; },
  mixed: x => { x.file.report.candidate.dirty = true; },
  timing: x => { x.file.life.room_ms.signal_ready = x.file.report.lifecycle.room_ms.signal_ready = 2; },
  mismatched: x => { x.file.life.exit = 1; },
  missingStopTime: x => { x.file.life.elapsed_ms = x.file.report.lifecycle.elapsed_ms = null; },
  invalidReadyTime: x => { x.file.life.readiness.elapsed_ms = x.file.report.lifecycle.readiness.elapsed_ms = '100'; },
  screenshot: x => { x.file.image[8] ^= 1; },
})) {
  test('reject ' + name, () => {
    const x = fixture();
    mutate(x);
    assert.throws(x.run);
  });
}
