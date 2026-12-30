import { summarize } from './correlate.mjs';

// Mutate copies of the same captured run in memory. No additional commands
// are sent, and a malformed fixture is never written to the evidence directory.
export function checkNegatives(stdout, pid, run, baseline) {
  const format = baseline[0].resources.format;
  const lines = stdout.split(/\r?\n/);
  const find = predicate => {
    const i = lines.findIndex(predicate);
    if (i < 0) throw new Error('S6 negative fixture missing');
    return i;
  };
  const event = (name, extra = () => true) => find(l => {
    if (!l.startsWith('b15_trace=')) return false;
    const row = JSON.parse(l.slice('b15_trace='.length));
    return row.event === name && extra(row);
  });
  const first = baseline[0].connections[0].messages.find(r => r.action === 'PlayCard');
  const received = event('CommandResult', r => r.command === first.command);
  const tests = [];
  function reject(label, index, replace = () => '') {
    const copy = lines.slice();
    copy[index] = replace(copy[index]);
    if (copy[index] === lines[index]) throw new Error('Unchanged S6 fixture: ' + label);
    try { summarize(copy.join('\n'), pid, run, format); }
    catch { tests.push(label); return; }
    throw new Error('False positive: ' + label);
  }
  reject('missing_send', event('sent', r => r.command === first.command));
  reject('missing_queue', find(l => l.includes('event=queued') && l.includes('code=RoomClosed')));
  reject('missing_write', find(l => l.endsWith('event=written seq=' + first.write_seq)));
  reject('missing_receipt', received);
  reject('duplicate_receipt', received, line => line + '\n' + line);
  reject('cross_connection', received, line => line.replace('"C1"', '"C2"'));
  reject('cross_room', find(l => l.startsWith('event=room_decided ')), line =>
    line.replace(/room_id=\S+/, 'room_id=unknown'));
  reject('wrong_commit', received, line => line.replace('"commits":1', '"commits":2'));
  reject('missing_push', event('StateUpdate', r => r.reason === 'card_played'));
  reject('missing_udp', find(l => l.includes('event=udp ')));
  reject('missing_notice', event('RoomClosed'));
  reject('missing_server_fin', find(l => l.includes('event=fin ')));
  reject('missing_client_fin', event('FIN'));
  reject('missing_callback', event('Disconnected'));
  const restart = find(l => l.startsWith('b16_generation=1 '));
  reject('missing_restart', restart);
  reject('cross_run', restart, l => l.slice(0,-1) + (l.endsWith('0') ? '1' : '0'));
  const conn = find(l => l.startsWith('b16_link=C1 '));
  reject('cross_instance', conn, () => lines.findLast(l => l.startsWith('b16_link=C1 ')));
  const tainted = lines.slice();
  tainted[received] = tainted[received].replace('{',
    '{"payload":{"self_hand":["SENSITIVE_TEST"]},"private_key":"SENSITIVE_TEST",');
  if (JSON.stringify(summarize(tainted.join('\n'), pid, run, format)) !== JSON.stringify(baseline))
    throw new Error('S6 projection leaked untrusted fields');
  return [...tests, 'sensitive_fields'];
}
