// Only publish scripted tool observations. Real rooms have a separate future entry point.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cases = ['B14-01', 'B14-02', 'B14-03', 'B14-04',
  'loss', 'isolation', 'lobby', 'early-fin', 'retries', 'interleaved'];
const missing = ['Enqueued', 'Dequeued', 'Decided', 'Cleaned'];

// Only compare client observations. The server callback may race the client's FIN read.
function mixedFifo(rows) {
  const peer = rows.filter(row => row.connection === 'C2');
  const handled = peer.filter(row => row.event === 'HandlerCalled');
  const received = peer.filter(row =>
    ['StateUpdate', 'ControlResult', 'LeaveRoomResult', 'FIN'].includes(row.event));
  if (received.length !== 5 || handled.length < 2) return false;
  const [sync, control, push, leave, fin] = received;
  return sync.event === 'StateUpdate' && !!sync.command && sync.seq === 3 &&
    handled.at(-2).command === control.command && handled.at(-1).command === leave.command &&
    handled.at(-1).order < control.order && control.command !== leave.command &&
    control.event === 'ControlResult' && !!control.command && control.seq === sync.seq &&
    control.code === 'ALREADY_JOINED' && control.status === 'rejected' &&
    push.event === 'StateUpdate' && push.command === undefined && push.seq === 4 &&
    leave.event === 'LeaveRoomResult' && !!leave.command && leave.status === 'applied' && leave.seq === 5 &&
    fin.event === 'FIN' && fin.command === undefined && fin.seq === leave.seq;
}

// These two scripts start after admission on one connection. A join is never
// evidence of a sync or play. Do not impose reply parity on disconnect cases.
function afterJoin(rows, validate) {
  const joins = rows.filter(row => row.event === 'JoinRoomResult');
  if (joins.length !== 1 || joins[0].status !== 'applied') return false;
  const [join] = joins;
  const events = rows.slice(join.order).filter(row => !['close', 'Disconnected'].includes(row.event));
  if (!events.every(row => row.connection === join.connection && row.room === join.room &&
    row.command && row.command !== join.command)) return false;
  // The handler may run before the local write returns. Compare each stream
  // separately instead of assuming a total order between those two events.
  const writes = events.filter(row => row.event === 'writing');
  const outcomes = events.filter(row => !['writing', 'sent', 'HandlerCalled'].includes(row.event));
  if (writes.length !== outcomes.length) return false;
  for (const kind of ['sent', 'HandlerCalled']) {
    const seen = events.filter(row => row.event === kind);
    if (seen.length !== writes.length || !seen.every((row, i) =>
      row.command === writes[i].command && row.attempt === writes[i].attempt &&
      writes[i].order < row.order && row.order < outcomes[i].order)) return false;
  }
  return validate(writes, outcomes);
}

function earlyFin(writes, outcomes) {
  if (writes.length !== 2) return false;
  const [first, second] = writes;
  const [sync, fin] = outcomes;
  return first.command !== second.command && second.order < sync.order &&
    sync.event === 'StateUpdate' && sync.command === first.command && sync.seq === 3 &&
    fin.event === 'early_fin' && fin.command === second.command && fin.seq === sync.seq;
}

function retries(writes, outcomes) {
  if (writes.length !== 25) return false;
  return writes.every((write, i) => {
    const attempt = i + 1;
    const reply = outcomes[i];
    if (write.command !== writes[0].command || write.attempt !== attempt ||
        reply.event !== 'CommandResult' || reply.command !== write.command ||
        reply.attempt !== attempt || reply.seq !== attempt + 2 || reply.revision !== 6) return false;
    if (attempt === 24) {
      return write.variant === 'modified' && reply.status === 'rejected' && reply.code === 'COMMAND_ID_CONFLICT';
    }
    if (write.variant !== (attempt === 23 ? 'reordered' : 'original')) return false;
    if (attempt === 1) return reply.status === 'applied' && reply.code === null;
    return reply.status === 'duplicate' && reply.code === 'DUPLICATE_COMMAND' && reply.original_revision === 6;
  });
}

// Reject a misplaced file, a truncated trace, or a cross-connection attempt mixup.
export function checkCase(data, run, name) {
  if (data?.run !== run || data.case !== name || data.mode !== 'tools' || data.formal !== 'pending' ||
      JSON.stringify(data.unobserved) !== JSON.stringify(missing) || !Array.isArray(data.observations)) return false;
  const writes = new Map(), replies = new Map(), connected = new Set(), closed = new Set(), rooms = new Set();
  for (const [i, row] of data.observations.entries()) {
    if (row?.order !== i + 1 || !/^C[1-9]\d*$/.test(row.connection)) return false;
    if (row.event === 'HelloAck') {
      if (connected.has(row.connection) || !row.command || row.attempt !== 1) return false;
      connected.add(row.connection);
    }
    if (!connected.has(row.connection)) return false;
    if (row.event === 'Disconnected') {
      if (closed.has(row.connection)) return false;
      closed.add(row.connection);
    }
    if (row.room !== undefined) {
      if (!/^R[1-9]\d*$/.test(row.room)) return false;
      rooms.add(row.room);
    }
    if (!row.command) {
      if (row.attempt !== undefined) return false;
      continue;
    }
    if (!/^Q[1-9]\d*$/.test(row.command) || !Number.isSafeInteger(row.attempt) || row.attempt < 1) return false;
    if (row.event === 'HelloAck') continue;
    const key = row.connection + '/' + row.command;
    if (row.event === 'writing') {
      if (row.attempt !== (writes.get(key) ?? 0) + 1) return false;
      writes.set(key, row.attempt);
    } else if (row.attempt > (writes.get(key) ?? 0)) return false;
    else if (row.event !== 'HandlerCalled' && row.event !== 'sent') {
      if (row.attempt !== (replies.get(key) ?? 0) + 1) return false;
      replies.set(key, row.attempt);
    }
  }
  if (!writes.size || closed.size !== connected.size || rooms.size !== (name === 'B14-04' ? 2 : 1)) return false;
  if (name === 'isolation') return connected.size === 2 && mixedFifo(data.observations);
  if (name === 'early-fin') return connected.size === 1 && afterJoin(data.observations, earlyFin);
  if (name === 'retries') return connected.size === 1 && afterJoin(data.observations, retries);
  return true;
}

export function revision(cwd) {
  const git = (...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  const head = git('rev-parse', 'HEAD');
  const files = git('status', '--porcelain');
  return {
    commit: head.status === 0 && /^[0-9a-f]{40,64}$/.test(head.stdout.trim()) ? head.stdout.trim() : null,
    dirty: files.status === 0 ? Boolean(files.stdout) : null,
  };
}

export function beginRun(root, integration) {
  const started = new Date().toISOString();
  const run = 'B15-' + started.replace(/[-:.]/g, '') + '-' + randomBytes(6).toString('hex');
  const parent = join(root, 'artifacts', 'b15');
  mkdirSync(parent, { recursive: true });
  const dir = join(parent, run);
  mkdirSync(dir); // fail on collision, never mix runs
  const info = { run, started, mode: 'tools', formal: 'pending',
    client: revision(root), integration: revision(integration),
    node: process.version, platform: process.platform, arch: process.arch };
  const save = (file, data) => writeFileSync(join(dir, file), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  save('run.json', info);
  return {
    dir, run,
    finish(success) {
      const reports = cases.map(name => {
        try {
          const data = JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'));
          if (checkCase(data, run, name)) {
            return { case: name, evidence: name + '.json', formal: 'pending',
              events: data.observations.length, unobserved: missing };
          }
        } catch (error) {
          if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        }
        return { case: name, evidence: null, formal: 'pending' };
      });
      const complete = success && reports.every(item => item.evidence);
      save('result.json', { ...info, finished: new Date().toISOString(),
        result: complete ? 'passed' : 'failed', cases: reports,
        a11: Array.from({ length: 16 }, (_, i) => ({
          case: 'S5-' + String(i + 1).padStart(2, '0'), result: 'pending',
        })) });
      return complete;
    },
  };
}
