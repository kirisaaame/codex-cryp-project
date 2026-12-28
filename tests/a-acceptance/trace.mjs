// Read a local page export. Return only an explicit, non-identifying projection.
// A browser export cannot by itself establish UDP delivery or certify an S7 run.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function verify(ok) {
  if (!ok) throw new Error('Unrecognized or inconsistent trace');
}
const transports = ['webtransport_quic', 'ws_unencrypted', 'wss'];
const scenarios = ['normal', 'duplicate_request', 'forged_value', 'cert'];

// Do not forward unknown keys even if this secondary scan does not recognize them.
const forbidden = new Set(['privatekey', 'traffickeys', 'trafficsecret', 'keylog', 'sslkeylogfile',
  'selfhand', 'hand', 'drawpile', 'cardinstanceid', 'rng', 'rngstate', 'invitation',
  'invitetoken', 'access', 'rawframe', 'rawlog', 'payload', 'secret', 'seed']);
function findings(value) {
  if (typeof value === 'string') {
    return Number(/-----BEGIN [^-\n]*PRIVATE KEY-----|CLIENT_RANDOM\s+[a-f0-9]{64}|[?#&](?:room|access|token)=/i.test(value));
  }
  if (value === null || typeof value !== 'object') return 0;
  return Object.entries(value).reduce((sum, [k, v]) =>
    sum + Number(forbidden.has(k.toLowerCase().replace(/[^a-z]/g, ''))) + findings(v), 0);
}

export function project(data) {
  const { scenario, transport, traces } = data;
  verify(transports.includes(transport) && scenarios.includes(scenario));
  verify(Array.isArray(traces) && traces.length > 0 && traces.length <= 32);
  const commands = new Map(), attempts = new Set(), applied = new Set();
  const rows = traces.map(t => {
    const { command_id: command, attempt_id: attempt, status, code, events } = t;
    verify([command, attempt].every(v => typeof v === 'string' && v.length && v.length <= 64));
    verify(!attempts.has(attempt) && command !== attempt);
    attempts.add(attempt);
    if (!commands.has(command)) commands.set(command, commands.size + 1);
    verify(Array.isArray(events) && events.length > 0 && events.every(e =>
      e.command_id === command && e.trace_id === command));
    const nodes = name => events.filter(e => e.node === name);
    function runtime(name, outcome, reason) {
      const list = nodes(name);
      verify(list.length === 1 && list[0].source === 'server_runtime'
        && list[0].outcome === outcome && (list[0].code ?? null) === reason);
      return events.indexOf(list[0]);
    }
    const commits = nodes('state_commit').length;
    verify((scenario === 'cert') === (status === 'blocked'));
    if (status === 'applied') {
      verify(!applied.has(command) && code === null);
      const decoded = runtime('decode', 'passed', null);
      const dedup = runtime('dedup', 'passed', null);
      const commit = runtime('state_commit', 'passed', null);
      verify(decoded < dedup && dedup < commit);
      applied.add(command);
    } else if (status === 'duplicate') {
      verify(applied.has(command) && code === 'DUPLICATE_COMMAND' && !commits && !nodes('rule_check').length);
      verify(runtime('decode', 'passed', null) < runtime('dedup', 'info', code));
    } else if (status === 'rejected') {
      verify(scenario === 'forged_value' && code === 'UNKNOWN_FIELD' && !commits
        && !nodes('dedup').length && !nodes('rule_check').length);
      runtime('decode', 'rejected', code);
    } else {
      // The old standalone Node probe is explicitly diagnostic only.
      verify(scenario === 'cert' && status === 'blocked' && !commits && !nodes('decode').length);
      const cert = nodes('certificate_verify');
      verify(cert.length === 1 && cert[0].executor === 'node_tls_probe' && cert[0].outcome === 'rejected');
    }
    return { command: commands.get(command), attempt: attempts.size, status, commits };
  });
  return { scenario, transport, sensitiveFindings: findings(data),
    diagnosticOnly: transport !== 'webtransport_quic' || scenario === 'cert', rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw new Error();
    const result = project(JSON.parse(readFileSync(process.argv[2], 'utf8')));
    console.log(JSON.stringify(result));
    if (result.sensitiveFindings) process.exitCode = 1;
  } catch {
    console.error('Expected a supported local game trace. No raw data exported.');
    process.exitCode = 2;
  }
}
