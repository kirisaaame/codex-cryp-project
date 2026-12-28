import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveExperiment, experimentBadgeText, experimentImpact, helloMismatch, joinRoomPayload } from '../web/game/experiment.mjs';

const RUN = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';

test('isolated experiment metadata is frozen and malformed values stay blocked', () => {
  assert.equal(resolveExperiment(null), null);
  assert.equal(resolveExperiment({ scenario: 'normal', experiment_run_id: null, room_id: null }).fixed, false);
  const cert = resolveExperiment({ scenario: 'cert_hostname', experiment_run_id: null, room_id: null });
  assert.equal(cert.scene, 'cert'); assert.equal(cert.label, '主机名不符'); assert.equal(cert.invalid, null);
  const fixed = resolveExperiment({ scenario: 'duplicate_request', experiment_run_id: RUN, room_id: ROOM });
  assert.equal(fixed.fixed, true); assert.equal(fixed.scene, 'duplicate_request');
  assert.equal(Object.isFrozen(fixed), true);
  assert.ok(resolveExperiment({ scenario: 'unknown', experiment_run_id: null, room_id: null }).invalid);
  assert.ok(resolveExperiment({ scenario: 'duplicate_request', experiment_run_id: null, room_id: ROOM }).invalid);
  assert.ok(resolveExperiment({ scenario: 'duplicate_request', experiment_run_id: RUN, room_id: null }).invalid);
  assert.ok(resolveExperiment({ scenario: 'normal', experiment_run_id: RUN, room_id: null }).invalid);
});

test('badge and impact copy identify the fixed scenario', () => {
  const fixed = resolveExperiment({ scenario: 'duplicate_request', experiment_run_id: RUN, room_id: ROOM });
  assert.match(experimentBadgeText(fixed), /独立实验 · 重复请求 · RUN 11111111/);
  assert.match(experimentImpact(fixed), /固定开局房间 22222222/);
  const cert = resolveExperiment({ scenario: 'cert_untrusted', experiment_run_id: null, room_id: null });
  assert.match(experimentBadgeText(cert), /独立证书实验 · 证书不受信任/);
  assert.match(experimentImpact(cert), /不判定具体证书原因/);
});

test('HelloAck must match the frozen scenario and run id before any room command', () => {
  const fixed = resolveExperiment({ scenario: 'duplicate_request', experiment_run_id: RUN, room_id: ROOM });
  assert.equal(helloMismatch(fixed, { scenario: 'duplicate_request', experiment_run_id: RUN }), null);
  assert.match(helloMismatch(fixed, { scenario: 'duplicate_request', experiment_run_id: null }), /身份不匹配/);
  assert.match(helloMismatch(fixed, { scenario: 'normal', experiment_run_id: RUN }), /身份不匹配/);
  const cert = resolveExperiment({ scenario: 'cert_untrusted', experiment_run_id: null, room_id: null });
  assert.equal(helloMismatch(cert, { scenario: 'normal', experiment_run_id: null }).includes('身份不匹配'), true);
  assert.equal(helloMismatch(null, { scenario: 'normal', experiment_run_id: null }), null);
  assert.match(helloMismatch(resolveExperiment({ scenario: 'normal', experiment_run_id: RUN, room_id: null }), { scenario: 'normal', experiment_run_id: null }), /配置无效/);
});

test('fixed experiment JoinRoom always joins the frozen room with the frozen run id', () => {
  const fixed = resolveExperiment({ scenario: 'forged_value', experiment_run_id: RUN, room_id: ROOM });
  assert.deepEqual(joinRoomPayload(fixed, { mode: 'create', target: 'ignored', name: '甲' }), {
    mode: 'join', target_room_id: ROOM, display_name: '甲', experiment_run_id: RUN,
  });
  assert.deepEqual(joinRoomPayload(null, { mode: 'create', target: '', name: '甲' }), {
    mode: 'create', target_room_id: null, display_name: '甲', experiment_run_id: null,
  });
  assert.deepEqual(joinRoomPayload(null, { mode: 'join', target: ROOM, name: '乙' }), {
    mode: 'join', target_room_id: ROOM, display_name: '乙', experiment_run_id: null,
  });
});