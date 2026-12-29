import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExport, serializeExport } from '../web/visualization/export.mjs';

const ROOM = '11111111-1111-4111-8111-111111111111';
const BATTLE = '22222222-2222-4222-8222-222222222222';
const ME = '33333333-3333-4333-8333-333333333333';
const PEER = '44444444-4444-4444-8444-444444444444';
const RUN = '55555555-5555-4555-8555-555555555555';
const TRACE = '66666666-6666-4666-8666-666666666666';
const COMMAND = '77777777-7777-4777-8777-777777777777';
const ATTEMPT = '88888888-8888-4888-8888-888888888888';
const EVENT = '99999999-9999-4999-8999-999999999999';

function fixture() {
  return {
    scenario: 'normal',
    transport: 'ws_unencrypted',
    snapshot: { room_id: ROOM, battle_id: BATTLE, viewer_player_id: ME, experiment_run_id: null },
    sceneResult: {
      run_id: RUN, event_id: EVENT, case: 'hostname', source: 'server_runtime', executor: 'node_tls_probe',
      verified: false, blocked: true, code: 'ERR_TLS_CERT_ALTNAME_INVALID', category: 'certificate_error',
      duration_ms: 4.125, protocol: null, cipher: null, certificate_fingerprint256: 'AB:'.repeat(31) + 'AB',
    },
    traces: [{
      command_id: COMMAND, attempt_id: ATTEMPT, connection_trace_id: TRACE, label: '出牌', certificate: false,
      status: 'applied', code: null,
      events: [
        { event_id: EVENT, trace_id: TRACE, command_id: COMMAND, room_id: ROOM, battle_id: BATTLE, sequence: 0, node: 'serialize', outcome: 'passed', source: 'client_runtime' },
        { event_id: EVENT, trace_id: TRACE, command_id: COMMAND, room_id: ROOM, battle_id: BATTLE, sequence: 1, node: 'authorize', outcome: 'passed', source: 'server_runtime', code: null },
      ],
    }],
    connection: {
      trace_id: TRACE, status: 'ready', code: null,
      events: [
        { event_id: EVENT, trace_id: TRACE, sequence: 0, source: 'client_runtime', node: 'connection_start', outcome: 'entered', code: null },
        { event_id: EVENT, trace_id: TRACE, sequence: 1, source: 'client_runtime', node: 'connection_ready', outcome: 'passed', code: null, negotiated: { alpn: 'h3', tls_version: 'TLSv1.3', group: 'X25519', cipher: 'TLS_AES_256_GCM_SHA384', raw: 'drop-me' } },
      ],
    },
  };
}

const chatEvents = [
  { alias: 'C1', node: 'select', source: 'client', result: 'tactics' },
  { alias: 'C1', node: 'relay', source: 'server', result: 'written', direction: 'i2r', seq: 2 },
  { alias: 'C1', node: 'block', source: 'sender', result: 'LIMIT' },
];

test('room-code serialization clears room IDs at all depths without changing live or replay data', () => {
  const input = fixture();
  input.connection.events[1].room_id = ROOM;
  const original = structuredClone(input);
  const data = buildExport(input);
  const ordinary = JSON.stringify(data, null, 2);
  const body = serializeExport(data, true);
  const output = JSON.parse(body);
  assert.equal(body.includes(ROOM), false);
  assert.equal(output.room_id, null);
  assert.equal(output.connection.events[1].room_id, null);
  assert.deepEqual(output.traces[0].events, original.traces[0].events.map(e => ({ ...e, room_id: null })));
  assert.deepEqual(input, original);
  assert.equal(serializeExport(data, false), ordinary);
});

test('single-stream export keeps its original shape and identifiers', () => {
  const data = buildExport({ ...fixture(), chatEvents: [] });
  assert.equal(data.room_id, ROOM);
  assert.equal(data.experiment_run_id, RUN);
  assert.equal(data.traces[0].command_id, COMMAND);
  assert.equal(data.connection.trace_id, TRACE);
  assert.equal(data.certificate_result.run_id, RUN);
  assert.deepEqual(data.chat_events, []);
});

test('chat-enabled export strips raw identifiers and sensitive fields across nested records', () => {
  const data = buildExport({ ...fixture(), chatEvents });
  const body = JSON.stringify(data);
  for (const raw of [ROOM, BATTLE, ME, PEER, RUN, TRACE, COMMAND, ATTEMPT, EVENT, 'drop-me', 'certificate_fingerprint256', 'battle_id', 'command_id', 'attempt_id', 'trace_id', 'event_id']) {
    assert.equal(body.includes(raw), false, raw);
  }
  assert.equal(body.includes(`"room_id":"${ROOM}"`), false);
  assert.equal(data.room_id, null);
  assert.equal(data.experiment_run_id, null);
  assert.equal(data.privacy, 'anonymized_for_chat_export');
  assert.equal(data.traces[0].trace, 1);
  assert.equal(data.traces[0].label, '出牌');
  assert.deepEqual(data.traces[0].events.map(e => [e.sequence, e.node, e.outcome, e.source]), [
    [0, 'serialize', 'passed', 'client_runtime'],
    [1, 'authorize', 'passed', 'server_runtime'],
  ]);
  assert.equal(data.connection.status, 'ready');
  assert.deepEqual(data.connection.events[1].negotiated, {
    alpn: 'h3', tls_version: 'TLSv1.3', group: 'X25519', cipher: 'TLS_AES_256_GCM_SHA384',
  });
  assert.equal(data.certificate_result.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
  assert.equal(data.certificate_result.verified, false);
  assert.equal(data.certificate_result.blocked, true);
  assert.equal('run_id' in data.certificate_result, false);
  assert.equal('event_id' in data.certificate_result, false);
  assert.equal('certificate_fingerprint256' in data.certificate_result, false);
  assert.equal(data.chat_events.length, 3);
  assert.equal(data.chat_events[2].result, 'LIMIT');
});

test('malformed chat events still force anonymization for the whole export', () => {
  const data = buildExport({ ...fixture(), chatEvents: [{ raw: 'bad' }] });
  assert.equal(data.room_id, null);
  assert.deepEqual(data.chat_events, []);
  assert.equal(JSON.stringify(data).includes(ROOM), false);
});

test('chat-enabled export remains anonymized before chat, during chat, after close and after reopen', () => {
  const states = [
    ['fresh', []],
    ['chatting', chatEvents],
    ['closed', []],
    ['reopened', [{ alias: 'C2', node: 'select', source: 'client', result: 'tactics' }]],
  ];
  for (const [state, events] of states) {
    const data = buildExport({ ...fixture(), chatEvents: events, chatEnabled: true });
    assert.equal(data.room_id, null, `${state}: room_id`);
    assert.equal(data.experiment_run_id, null, `${state}: experiment_run_id`);
    assert.equal(data.privacy, 'anonymized_for_chat_export', `${state}: privacy`);
    assert.equal(data.traces[0].trace, 1, `${state}: trace`);
    assert.equal(data.traces[0].events.length, 2, `${state}: events`);
    assert.equal('command_id' in data.traces[0], false, `${state}: command_id`);
    assert.equal(data.connection.status, 'ready', `${state}: connection`);
    assert.equal('trace_id' in data.connection, false, `${state}: trace_id`);
    assert.equal(data.certificate_result.code, 'ERR_TLS_CERT_ALTNAME_INVALID', `${state}: certificate`);
    assert.equal('run_id' in data.certificate_result, false, `${state}: certificate run_id`);
    assert.equal(data.chat_events.length, Math.min(events.length, 3), `${state}: chat_events`);
    const body = serializeExport(data);
    assert.equal(serializeExport(data, true), body, `${state}: room code preserves chat anonymization`);
    for (const raw of [ROOM, BATTLE, ME, PEER, RUN, TRACE, COMMAND, ATTEMPT, EVENT, 'drop-me', 'certificate_fingerprint256']) {
      assert.equal(body.includes(raw), false, `${state}: leaked ${raw}`);
    }
  }
});

test('explicit single-stream export keeps its original shape when chat mode is off', () => {
  const data = buildExport({ ...fixture(), chatEvents: [], chatEnabled: false });
  assert.equal(data.room_id, ROOM);
  assert.equal(data.experiment_run_id, RUN);
  assert.equal('privacy' in data, false);
  assert.equal(data.note.startsWith('Runtime trace export'), true);
  assert.deepEqual(data.chat_events, []);
});
