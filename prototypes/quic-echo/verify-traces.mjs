import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../../server/index.mjs';
import { harness } from './harness.mjs';
import { withFirefox } from './firefox.mjs';
import { certs, labCerts, origin, serve } from './serve.mjs';

const { run, startRust, log, until } = harness('B04');
const samples = [];
const examples = JSON.parse(readFileSync('protocol/examples.json')).examples;
const forged = examples.find(e => e.name === 'forged_damage').message;

// Runs in Firefox. Keep application data in the page and return only the
// observer's records, the actual send counts and a revision for comparison.
async function capture(page, scenario) {
  const quic = ['certificate_failure', 'forged_value'].includes(scenario);
  const sample = await page.evaluate(async ({ scenario, quic, forged }) => {
    const { selectTransport } = await import('/transport/index.mjs');
    const { createSession } = await import('/transport/session.mjs');
    const { replayTrace } = await import('/transport/trace.mjs');
    const { openTransport } = selectTransport(quic ? 'quic' : 'ws');
    let sends = 0, snapshot, connection, latest, before, after, revision;
    const commands = [];
    const session = createSession(callbacks => {
      const channel = openTransport(callbacks);
      return { ...channel, send(text) { const write = channel.send(text); sends++; return write; } };
    }, {
      onActivity() {}, onClose() {}, onError() {},
      onMessage(m) { if (m.payload.snapshot) snapshot = m.payload.snapshot; },
      onTrace(record) {
        if (record.kind === 'connection') connection = record;
        else latest = record;
      },
    });
    function replay(record) {
      const steps = [];
      before = sends;
      replayTrace(record, step => steps.push(step));
      after = sends;
      if (steps.length !== record.steps.length || steps.some((step, i) => step !== record.steps[i])) {
        throw new Error('Replay changed the observation');
      }
    }
    try {
      if (scenario === 'certificate_failure') {
        await session.connect().then(() => { throw new Error('Unexpected Hello'); }, () => {});
        replay(connection);
      } else {
        await session.connect();
        let play;
        if (quic) {
          play = session.command('PlayCard', forged, forged.payload);
        } else {
          await session.request({ web_demo_version: 1, type: 'QuickStart', command_id: crypto.randomUUID(),
            scenario, display_name: 'B04-private' });
          revision = snapshot.revision;
          // Five cards out of nine always contain at least one of the five attacks.
          const card = snapshot.self_hand.find(c => c.definition_id === 'spark_strike')
            ?? snapshot.self_hand.find(c => c.definition_id === 'heavy_pulse');
          play = session.command('PlayCard', snapshot, {
            card_instance_id: card.card_instance_id, target: { kind: 'enemy', entity_id: snapshot.enemy.entity_id },
          });
        }
        await session.request(play);
        commands.push(latest);
        replay(latest);
        if (scenario === 'duplicate_request') {
          const reply = await session.request(play);
          if (reply.payload.original?.status !== 'applied') throw new Error('Missing original verdict');
          commands.push(latest);
        }
      }
    } finally { session.disconnect(); }
    return { scenario, connection, commands, revision, before, after, sends };
  }, { scenario, quic, forged: quic ? forged : null });
  assert.equal(sample.before, sample.after);
  const { connection, commands, sends } = sample;
  const nodes = record => record.steps.map(step => step.node ?? step.state);
  if (scenario === 'certificate_failure') {
    assert.deepEqual(nodes(connection), ['connecting', 'failed']);
    assert.equal(connection.steps.at(-1).cause, 'undetermined');
    assert.equal(sends, 0);
  } else {
    assert.deepEqual(nodes(connection), ['connecting', 'ready', 'serialize', 'transport_send',
      'receipt', 'hello_confirmed', 'closed']);
    for (const record of commands) {
      assert.equal(record.connection_trace_id, connection.trace_id);
      assert.equal(record.connection_id, connection.connection_id);
      assert.notEqual(record.trace_id, connection.trace_id);
      assert.equal(record.steps.at(-1).source, 'client_runtime');
      assert.ok(record.steps.slice(2, -1).every(e => e.source === 'server_runtime'));
    }
    const [first, retry] = commands;
    assert.equal(sends, commands.length + (quic ? 1 : 2));
    if (quic) {
      assert.deepEqual(nodes(first), ['serialize', 'transport_send', 'decode', 'receipt']);
      assert.equal(first.steps[2].explanation_key, 'decode.rejected');
      assert.equal(first.steps[2].code, 'UNKNOWN_FIELD');
    } else {
      assert.deepEqual(nodes(first), ['serialize', 'transport_send', 'decode', 'authorize',
        'dedup', 'rule_check', 'state_commit', 'receipt']);
      assert.equal(first.result, 'applied');
      assert.equal(first.revision, sample.revision + 1);
      if (scenario === 'duplicate_request') {
        assert.equal(first.command_id, retry.command_id);
        assert.notEqual(first.attempt_id, retry.attempt_id);
        assert.equal(retry.result, 'duplicate');
        assert.equal(retry.revision, first.revision);
        assert.deepEqual(nodes(retry), ['serialize', 'transport_send', 'decode', 'authorize', 'dedup', 'receipt']);
        assert.equal(retry.steps.at(-2).code, 'DUPLICATE_COMMAND');
      }
    }
  }
  assert.doesNotMatch(JSON.stringify(sample), /B04-private|payload|self_hand|display_name|card_instance_id|secret|token/i);
  samples.push({ origin: quic ? 'firefox_rust_quic_no_rooms' : 'firefox_node_ws_game', ...sample });
  log('evidence', { scenario, trace_id: connection.trace_id, before: sample.before, after: sample.after, sends });
  return sample;
}

async function verifyQuic(browser) {
  // Same browser trust store and URL. Only the server identity changes.
  const close = await serve({ lab: true });
  try {
    const page = await browser.newPage();
    const sockets = [];
    page.on('websocket', socket => sockets.push(socket.url()));
    await page.goto(origin + '/frames');
    const good = await startRust('trusted', undefined, { frames: true });
    try {
      const { connection, commands } = await capture(page, 'forged_value');
      await until(() => good.lines.includes('session=1 event=closed'), 'frame session FIN');
      const { lines } = good;
      assert.equal(lines.filter(l => l.includes('event=incoming ')).length, 1);
      assert.ok(lines.includes('session=1 event=stream early=false connection_id=' + connection.connection_id));
      assert.ok(lines.some(l => l.startsWith('session=1 event=accepted alpn=h3 ')));
      assert.ok(lines.includes('event=decode connection_id=' + connection.connection_id
        + ' command_id=' + commands[0].command_id + ' result=UNKNOWN_FIELD'));
      const hello = lines.filter(l => l.startsWith('event=server_hello '));
      assert.equal(hello.length, 1);
      assert.match(hello[0], /tls=1.3 suite=TLS_AES_256_GCM_SHA384 group=X25519 /);
      const udp = lines.find(l => l.startsWith('session=1 event=udp '));
      assert.match(udp, / rx=[1-9]\d* tx=[1-9]\d* rx_bytes=[1-9]\d* tx_bytes=[1-9]\d*$/);
      log('diagnostics', { source: 'server_runtime', connection_id: connection.connection_id,
        alpn: 'h3', negotiated: hello[0], udp: udp.slice(udp.indexOf('rx=')) });
    } finally { await good.stop(); }

    const leaf = new X509Certificate(readFileSync(new URL('server.pem', certs)));
    const trusted = new X509Certificate(readFileSync(new URL('ca.pem', labCerts)));
    assert.equal(leaf.checkHost('localhost'), 'localhost');
    assert.equal(leaf.verify(trusted.publicKey), false);
    const bad = await startRust('frames');
    try {
      await capture(page, 'certificate_failure');
      await until(() => bad.lines.some(l => l.includes('event=error')), 'failed handshake');
      assert.ok(!bad.lines.some(l => /event=(accepted|stream|decode|queued)/.test(l)));
      log('diagnostics', { fixture: 'different_ca', leaf: leaf.fingerprint256, accepted: 0, decoded: 0 });
    } finally { await bad.stop(); }
    assert.deepEqual(sockets, []);
    await page.close();
  } finally { await close(); }
}

await withFirefox(async browser => {
  log('browser', { version: browser.version(), node: process.version });
  await verifyQuic(browser);
  const app = await createApp({ port: 0, lab: false });
  try {
    const page = await browser.newPage();
    await page.goto(app.url);
    for (const scenario of ['normal', 'duplicate_request']) await capture(page, scenario);
    await page.close();
  } finally { await app.close(); }
}, { dir: labCerts });
assert.equal(new Set(samples.map(s => s.connection.trace_id)).size, 4);
writeFileSync(join(run, 'samples.json'), JSON.stringify(samples, null, 2) + '\n');
// The portable fixture keeps links between records, without live identifiers
// or pointers into this machine's audit logs. Never overwrite tracked files.
const aliases = new Map();
const portable = JSON.stringify(samples, (key, value) => {
  if (key === 'evidence_ref') return null;
  if (!key.endsWith('_id') || !value) return value;
  if (!aliases.has(value)) aliases.set(value, '00000000-0000-4000-8000-' + String(aliases.size + 1).padStart(12, '0'));
  return aliases.get(value);
}, 2);
writeFileSync(join(run, 'fixture.json'), portable + '\n');
log('evidence', { samples: samples.length, result: 'passed' });
