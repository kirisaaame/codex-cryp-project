// Offline consistency check for a local B-16 archive. The manifest detects
// accidental damage. It is not a signature or a substitute for replaying the test.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

function requireMatch(ok) {
  if (!ok) throw new Error('Incomplete or inconsistent B-16 archive');
}

function verify(run) {
  requireMatch(/^B16-[0-9a-f]{20}$/.test(run));
  const dir = join('artifacts/b16', run);
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  requireMatch(index.run === run && index.local === 'passed' && index.formal === 'pending');
  function read(name) {
    const data = readFileSync(join(dir, name));
    requireMatch(createHash('sha256').update(data).digest('hex') === index.sha256[name]);
    const result = JSON.parse(data);
    requireMatch(result.run === run);
    return result;
  }
  const { instances } = read('sessions.json');
  const play = read('play.json'), shutdown = read('shutdown.json');
  requireMatch(instances.length === 2 && instances[0].instance === play.instance &&
    play.instance === shutdown.instance && instances[1].instance === shutdown.restart.instance);
  for (const { transport, application, connections } of instances) {
    for (const c of connections) {
      function at(rows, offset, event, command) {
        const row = rows[offset - 1];
        requireMatch(row?.order === offset && row.event === event && row.connection === c.connection &&
          (row.command ?? null) === (command ?? null));
        return row;
      }
      for (const m of c.messages) {
        const queued = at(transport, m.queued, 'queued', m.command);
        requireMatch(queued.write_seq === m.write_seq && queued.code === m.type &&
          at(transport, m.written, 'written').write_seq === m.write_seq);
        requireMatch(at(application, m.received, m.type, m.command).message_seq === m.message_seq);
        if (m.command) at(transport, m.decode, 'decode', m.command);
        if (m.action) {
          at(application, m.sent, 'sent', m.command);
          at(application, m.enqueued, 'Enqueued', m.command);
          at(application, m.dequeued, 'Dequeued', m.command);
          if (m.decided) at(application, m.decided, 'Decided', m.command);
        }
      }
      at(transport, c.udp.order, 'udp');
      at(transport, c.server_fin, 'fin');
      at(transport, c.disconnected, 'disconnected');
      at(application, c.client_fin, 'FIN');
      at(application, c.callback, 'Disconnected');
    }
  }
  const [a, b] = instances[0].connections;
  requireMatch(isDeepStrictEqual(play.actions, a.messages.filter(m => m.action === 'PlayCard')) &&
    isDeepStrictEqual(play.updates, b.messages.filter(m => m.reason === 'card_played')) &&
    isDeepStrictEqual(shutdown.connections, [a,b].map(({messages, ...c}) => ({ ...c, notice: messages.at(-1) }))));
  console.log(run, 'verified');
}

const runs = process.argv.slice(2);
requireMatch(runs.length && new Set(runs).size === runs.length);
for (const run of runs) verify(run);
