// Synthetic records exercise the independent reader. No real game messages are stored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { headers } from './summary.mjs';
import { verifyDedup } from './verify-dedup.mjs';

const meta = { scope: 'TC-M03/M04 independent', run: 'a14-0123456789abcdef', total: 5,
  count: 1000, protocol: 'QUIC', endpoint: 'game', minSpacingMs: 55 };
const sample = [], csv = [headers.dedup], rounds = [];
for (let round = 1; round <= 5; round++) {
  for (let index = 1; index <= 1000; index++) {
    const intent = sample.length + 1, before = 4 + index, after = before + 1;
    sample.push({ round, index, session: round * 2 - index % 2, battle: Math.ceil(index/10), intent,
      before, after, repeat: after, result: 'applied', repeated: 'duplicate', original: 'applied', commits: 1, extra: 0 });
    const key = [meta.run, round, index, 'Q' + intent];
    csv.push([...key,'unique','applied','',before,after,false].join(','),
      [...key,'duplicate','duplicate','applied',after,after,false].join(','));
  }
  rounds.push({ round, count: 1000, revision: 1005, battles: 100, frames: 4400, connections: 2 });
}
const file = csv.join('\n') + '\n';
const result = { valid: true, closed: true, rounds, csvHash: createHash('sha256').update(file).digest('hex') };

test('dedup-only evidence never reports timing or extra rounds', () => {
  const metrics = verifyDedup(meta, result, sample, file);
  assert.equal(metrics.dedup.blocked, 5000);
  assert.equal(metrics.dedup.falsePositive, 0);
  assert.equal(metrics.rounds.length, 5);
  assert.ok(!('play' in metrics) && !('certificate' in metrics));
});

test('a smoke run, unfinished shutdown or a modified file cannot satisfy five rounds', () => {
  assert.throws(() => verifyDedup({ ...meta, scope: 'smoke' }, result, sample, file));
  assert.throws(() => verifyDedup(meta, { ...result, closed: false }, sample, file));
  assert.throws(() => verifyDedup(meta, result, sample, file.slice(0, -1)));
});

test('cross-checks each pair, session, revision, commit count and allowed fields', () => {
  for (const change of [{ session: 7 }, { extra: 1 }, { commits: 0 }, { before: 0 }, { repeat: 8 },
    { original: 'noop' }, { intent: 2 }, { command_id: 'private' }]) {
    const rows = [{ ...sample[0], ...change }, ...sample.slice(1)];
    assert.throws(() => verifyDedup(meta, result, rows, file));
  }
});
