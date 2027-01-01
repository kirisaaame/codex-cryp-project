import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timingReader } from './timing.mjs';
import { launchRoom } from '../../server/desktop/room.mjs';

// Synthetic data validates parsing only. Do not persist these examples as measurements.
const marker = 'event=s9_timing version=1';
const line = i => 'event=s9_play seq=' + i + ' start_us=' + i * 10000 +
  ' end_us=' + (i * 10000 + (i <= 100 ? 9900 : i - 100)) + ' result=applied';

function reader(n) {
  const r = timingReader();
  r.observe(marker);
  for (let i = 1; i <= n; i++) r.observe(line(i));
  return r;
}

test('the local timer cannot be turned on for a certificate fixture or by a flag alone', () => {
  for (const fixture of ['trusted', 'untrusted']) {
    assert.throws(() => launchRoom(fixture, { observeTiming() {} }), /Invalid timing observer/);
  }
  assert.throws(() => launchRoom(undefined, { observeTiming: true }), /Invalid timing observer/);
});

test('existing logs and pipe arrival never stand in for server timestamps', () => {
  const r = timingReader();
  r.observe('event=decode result=passed');
  r.observe('event=room_decided status=Applied');
  assert.throws(() => r.finish([]), /UNAVAILABLE/);
  assert.throws(() => r.observe(line(1)), /UNAVAILABLE/);
});

test('reject missing markers, unknown records, extra fields, gaps, repeats and clock errors', () => {
  assert.throws(() => timingReader().observe(line(1)), /INVALID_RECORD/);
  for (const value of [marker, 'event=s9_extra', line(2) + ' payload=private', line(1), line(3),
    line(2).replace('20000', '15000'), line(2).replace('29900', '19999'),
    line(2).replace('29900', '9007199254740992')]) {
    const r = reader(1);
    assert.throws(() => r.observe(value));
    assert.throws(() => r.observe(line(2)));
  }
});

test('reject incomplete, oversized, rejected and uncorrelated samples', () => {
  assert.throws(() => reader(23).finish(Array(24).fill('applied'), { smoke: true }), /INCOMPLETE/);
  assert.throws(() => reader(1100).observe(line(1101)), /SEQUENCE/);
  assert.throws(() => reader(24).finish(Array(24).fill('rejected'), { smoke: true }), /VERDICT/);
  const r = reader(23);
  r.observe(line(24).replace('applied', 'duplicate'));
  assert.throws(() => r.finish(Array(24).fill('applied'), { smoke: true }), /VERDICT/);
});

test('invalid timing runs keep only parsed rows and no raw pipe content', () => {
  const r = reader(1);
  assert.throws(() => r.observe(line(2) + ' extra=private'));
  const copy = r.records();
  assert.deepEqual(copy, [{ index: 1, start_us: 10000, end_us: 19900, result: 'applied' }]);
  copy[0].result = 'noop';
  assert.equal(r.records()[0].result, 'applied');
});

test('24 controls never generate percentiles; 1100 measurements exclude exactly 100 warmups', () => {
  const small = reader(24).finish(Array(24).fill('applied'), { smoke: true });
  assert.equal(small.p50_ms, undefined);
  const full = reader(1100).finish(Array(1100).fill('applied'));
  assert.equal(full.records.filter(r => r.warmup).length, 100);
  assert.equal(full.p50_ms, .5);
  assert.equal(full.p95_ms, .95);
});
