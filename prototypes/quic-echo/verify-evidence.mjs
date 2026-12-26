import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportEvidence } from './evidence/store.mjs';
import { withFirefox } from './firefox.mjs';
import { harness } from './harness.mjs';
import { createLauncher } from './isolation.mjs';
import { labCerts } from './serve.mjs';

const { log, until } = harness('B08');

// Keep the frame and display name inside Firefox. Bring back only identifiers
// and the codes actually received, independent of the server's write events.
async function exchange(page, id) {
  return page.evaluate(async id => {
    const { selectTransport } = await import('/transport/index.mjs');
    const { createSession } = await import('/transport/session.mjs');
    const { experiment } = await import('/transport/endpoint.mjs');
    const replies = [];
    let instance, connection;
    const session = createSession(selectTransport().openTransport, {
      onActivity() {}, onClose() {}, onError() {},
      onMessage(m) {
        if (m.type === 'HelloAck') {
          instance = m.server_instance_id;
          connection = m.payload.connection_id;
        }
        replies.push([m.command_id, m.message_seq, m.payload.code ?? m.type]);
      },
    });
    try {
      await session.connect();
      const join = () => session.command('JoinRoom', null, {
        mode: 'create', target_room_id: null, display_name: 'B08_PRIVATE',
        experiment_run_id: experiment.run_id,
      });
      const invalid = join();
      invalid.payload.damage = 9999;
      await session.request(invalid);
      const valid = { ...join(), command_id: id };
      await session.request(valid);
      await session.request(valid);
      return { instance, connection, replies };
    } finally { session.disconnect(); }
  }, id);
}

async function exercise(browser, options, count) {
  const closed = [];
  const launcher = createLauncher({
    evidence: { firefox: browser.version(), ...options },
    onEvent(e) { if (e.observation === 'closed') closed.push(e.session); },
  });
  const run = await launcher.start('duplicate_request');
  const sessions = [], command = randomUUID();
  try {
    const page = await browser.newPage();
    try {
      await page.goto(run.origin + '/frames');
      for (let i = 0; i < count; i++) {
        const session = await exchange(page, command);
        assert.deepEqual(session.replies.map(r => r[2]), ['HelloAck', 'UNKNOWN_FIELD', 'SERVER_BUSY', 'SERVER_BUSY']);
        sessions.push(session);
        await until(() => closed.length === sessions.length, 'session closed');
      }
    } finally { await page.close(); }
  } finally { await launcher.stop(); }
  const result = await run.closed;
  assert.equal(result.expected, true);
  return { run, sessions, evidence: result.evidence };
}

await withFirefox(async browser => {
  const { run, sessions, evidence } = await exercise(browser, {}, 2);
  assert.deepEqual(evidence, { coverage: 'complete', gaps: [], failures: 0 });
  const file = exportEvidence(run.run_id);
  const data = readFileSync(file, 'utf8');
  assert.doesNotMatch(data, /B08_PRIVATE|BEGIN .*PRIVATE KEY|CLIENT_RANDOM|TRAFFIC_SECRET|payload|self_hand|display_name|rng|seed/i);
  const { index, records, environment } = JSON.parse(data);
  assert.equal(environment.firefox, browser.version());
  assert.equal(index.connections.length, 2);
  assert.notEqual(sessions[0].connection, sessions[1].connection);
  for (const { instance, connection, replies } of sessions) {
    const c = index.connections.find(c => c.connection_id === connection);
    assert.equal(c.pid, run.pid);
    assert.equal(c.server_instance_id, instance);
    assert.equal(c.port, run.udpPort);
    assert.equal(records[c.server_hello - 1].suite, 'TLS_AES_256_GCM_SHA384');
    assert.equal(records[c.accepted - 1].alpn, 'h3');
    assert.ok(records[c.udp - 1].rx_bytes > 0 && records[c.udp - 1].tx_bytes > 0);
    assert.deepEqual(c.requests.map(r => [r.command_id, r.message_seq, r.code]), replies);
    assert.ok(c.requests.every(r => r.decode < r.queued && r.queued < r.written));
    log('evidence', { run_id: run.run_id, pid: run.pid, connection_id: connection, replies });
  }
  // A real filesystem error must not terminate the transport or count as a good sample.
  const root = mkdtempSync(join(tmpdir(), 'sgl-evidence-'));
  try {
    writeFileSync(join(root, 'quic'), 'blocked');
    const warnings = [];
    const failed = await exercise(browser, { root, warn: message => warnings.push(message) }, 1);
    assert.equal(failed.evidence.coverage, 'incomplete');
    assert.ok(warnings.some(w => w.includes(failed.run.run_id)));
    assert.throws(() => exportEvidence(failed.run.run_id, root));
    log('evidence', { fault: 'storage', coverage: failed.evidence.coverage, received: failed.sessions[0].replies.length });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, { dir: labCerts });
log('evidence', { result: 'passed', sessions: 2, replies: 8 });
