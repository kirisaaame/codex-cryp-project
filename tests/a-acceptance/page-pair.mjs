// A's offline cross-check for two independent B-16.3 browser reports.
// It checks the saved evidence, not the authenticity of the capture.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function requireMatch(ok, field) {
  if (!ok) throw new Error(field);
}

const negatives = [
  'missingHost', 'missingPeer', 'duplicate', 'earlyFIN', 'missingFIN', 'duplicateCallback',
  'stale', 'staleReceipt', 'wrongConnection', 'wrongSequence', 'noReplacement', 'lostSend',
  'lostPush', 'crossRun', 'crossPeer', 'duplicateAnimation', 'lostDecision', 'lostUDP',
  'lostWrite', 'lostServerFIN', 'sensitiveFieldsOmitted',
];

function checkTransport(rows, aliases) {
  const milestones = rows.filter(r => ['drained', 'endpoint_idle', 'stopped'].includes(r.event));
  requireMatch(milestones.length === 3 && rows.every((r, i) => r.order === i + 1 && (!r.connection || aliases.includes(r.connection))), 'order');
  const tail = rows.slice(-3);
  requireMatch(tail.length === 3 && tail[0].event === 'drained' && tail[0].cancelled === 0 &&
    tail[1].event === 'endpoint_idle' && tail[1].timeout === false && tail[2].event === 'stopped', 'shutdown');
  for (const alias of aliases) {
    const events = rows.filter(r => r.connection === alias).map(r => r.event);
    const expected = ['fin', 'disconnected', 'udp', 'closed'];
    const actual = events.filter(event => expected.includes(event));
    requireMatch(actual.join() === expected.join() && events.at(-1) === 'closed', 'connection cleanup');
  }
}

function checkRound(report, commit) {
  const { run, candidate, observer, startup, counts, rejected, result } = report;
  requireMatch(typeof run === 'string' && /^B163-[0-9a-f]{20}$/.test(run) && [candidate, observer].every(
    r => r.commit === commit && r.dirty === false), 'checkout');
  requireMatch(rejected.length === negatives.length && negatives.every(n => rejected.includes(n)), 'negative cases');
  requireMatch(startup.legacy === false && startup.exit === 1 && startup.room_config === 1 &&
    startup.room_init === 1 && startup.room_ready === 0 && startup.ready === 0 &&
    startup.published === 0 && startup.page_released === true, 'missing certificates');
  requireMatch(counts.sockets === 0 && counts.health === 0 && counts.errors === 0 &&
    result.offline === 'failed' && result.control_unchanged === true, 'control');
  const { shutdown, sessions, transport, restart, plays, exit } = result;
  checkTransport(transport.I1, ['C1', 'C2']);
  checkTransport(transport.I2, ['C3', 'C4', 'C5']);
  requireMatch(plays.length === 2 && plays[0].command !== plays[1].command &&
    plays[0].attempt !== plays[1].attempt && plays.every((p, i) => p.revision === i + 6 && p.commits === 1 &&
      p.status === 'applied' && p.public_match === true && p.private_separate === true && p.replacements > 0), 'plays');
  requireMatch(shutdown.length === 2, 'peers');
  for (const alias of ['C1', 'C2']) {
    const notice = shutdown.find(n => n.alias === alias);
    const session = sessions.find(s => s.alias === alias);
    const last = session.messages.at(-1);
    requireMatch(notice?.reason === 'server_shutdown' && notice.personal_view_match === true &&
      notice.revision === 7 && last.revision === 7 && last.type === 'RoomClosed' &&
      session.messages.filter(m => m.type === 'RoomClosed').length === 1, 'close notice');
    // Browser order numbers and server order numbers have different origins.
    requireMatch(['queued', 'written', 'decoded', 'delivered'].every(k =>
      Number.isSafeInteger(last[k]) && last[k] > 0 && last[k] === notice[k]) &&
      Number.isSafeInteger(notice.client_fin) && Number.isSafeInteger(notice.callback) &&
      last.queued < last.written && last.written < session.server_fin && session.server_fin === notice.server_fin &&
      last.decoded < last.delivered && last.delivered < notice.client_fin && notice.client_fin < notice.callback,
      'receipt order');
    for (const event of ['queued', 'written', 'fin']) {
      const index = event === 'fin' ? session.server_fin : last[event];
      const row = transport.I1[index - 1];
      requireMatch(row?.event === event && row.connection === alias && row.write_seq === last.write_seq, 'server event');
    }
  }
  requireMatch(restart.same_port === true && restart.new_instance === true && restart.new_summary === true &&
    restart.old_room === 'ROOM_NOT_FOUND' && exit.cancel_kept_game === true && exit.receipt === 'applied' &&
    Number.isInteger(exit.leave_ms) && exit.leave_ms >= 0 && exit.leave_ms <= 3000, 'restart');
  return { negatives: rejected.length, leaveMs: exit.leave_ms };
}

export function checkPagePair(commit, reports) {
  requireMatch(typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit) && reports.length === 2 &&
    reports[0].run !== reports[1].run, 'distinct runs');
  return reports.map(report => checkRound(report, commit));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [commit, ...paths] = process.argv.slice(2);
  try {
    if (paths.length !== 2) throw new Error();
    const reports = paths.map(path => JSON.parse(readFileSync(path, 'utf8')));
    console.log(JSON.stringify(checkPagePair(commit, reports)));
  } catch {
    console.error('Expected two consistent B-16.3 reports from the same clean candidate.');
    process.exitCode = 1;
  }
}
