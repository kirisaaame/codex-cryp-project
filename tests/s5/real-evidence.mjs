// Capture one isolated, single-threaded Rust test per child. Only allowlisted
// observations leave memory. Never persist or forward the raw transport logs.
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { revision } from './evidence.mjs';

export const realCases = ['S5-01', 'S5-02', 'S5-03', 'S5-04'];
const counters = ['rooms','bindings','ai_tasks','cache_entries','enqueued','dequeued','decided','cleaned'];
const stages = ['Enqueued','Dequeued','Decided','Cleaned'];
const events = new Set(['HelloAck','writing','sent','HandlerCalled','Disconnected','close','FIN',
  'StateUpdate','RoomClosed','CommandResult','JoinRoomResult','ProtocolError','LeaveRoomResult','early_fin']);
const alias = { connection: /^C[1-9]\d*$/, command: /^Q[1-9]\d*$/, room: /^R[1-9]\d*$/ };
const number = n => Number.isSafeInteger(n) && n >= 0;
const key = r => [r.connection, r.command, r.attempt].join('/');
function requireEvent(ok, reason) {
  if (!ok) throw new Error(reason);
}

function observation(raw, capture) {
  const row = { event: raw.event };
  requireEvent(events.has(row.event), 'unexpected observation');
  if (capture && raw.battle != null) {
    requireEvent(typeof raw.battle === 'string' && /^B[1-9]\d*$/.test(raw.battle), 'invalid battle alias');
    row.battle = raw.battle;
  }
  if (capture && number(raw.commits)) row.commits = raw.commits;
  for (const [field, pattern] of Object.entries(alias)) {
    if (raw[field] === undefined) continue;
    requireEvent(typeof raw[field] === 'string' && pattern.test(raw[field]), 'invalid alias');
    row[field] = raw[field];
  }
  for (const field of ['elapsed_ms','attempt','seq','revision','original_revision','round']) {
    if (number(raw[field])) row[field] = raw[field];
  }
  for (const field of ['variant','code','status','reason','phase','action']) {
    if (typeof raw[field] === 'string' && /^[a-zA-Z_]{1,48}$/.test(raw[field])) row[field] = raw[field];
  }
  return row;
}

// With one outstanding request at a time, the actor's decision belongs to
// its current dequeue. Match both identifiers since players may reuse an ID.
export function collect(stdout, verifyBinding) {
  // The historical "ready" field only records RoomService initialization.
  // Endpoint publication and transport readiness are verified independently.
  const rows = [], metrics = {}, ids = new Map(), pending = new Map();
  let handler, active, rebound = false, ready = false;
  function bind(raw, value) {
    requireEvent(raw && value && (!ids.has(raw) || ids.get(raw) === value), 'conflicting correlation');
    ids.set(raw, value);
  }
  function add(row) { rows.push({ ...row, order: rows.length + 1 }); }
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('b15_trace=')) {
      const row = observation(JSON.parse(line.slice('b15_trace='.length)), !!verifyBinding);
      if (row.event === 'HandlerCalled') handler = row;
      add(row);
    } else if (line.startsWith('b15_metrics=')) {
      const m = JSON.parse(line.slice('b15_metrics='.length));
      requireEvent(['initial','active','final'].includes(m.stage) && counters.every(k => number(m[k])), 'bad counters');
      metrics[m.stage] = Object.fromEntries(counters.map(k => [k, m[k]]));
    } else if (line === 'b15_stopped=rebound') {
      rebound = true;
    } else if (line.startsWith('event=room_')) {
      const f = Object.fromEntries(line.split(' ').map(x => x.split('=')));
      if (f.event === 'room_init' || f.event === 'room_ready') ready = true;
      if (f.event === 'room_enqueued') {
        requireEvent(handler && !f.result, 'rejected or unmatched enqueue');
        const {connection, command, attempt, room} = handler;
        verifyBinding?.(f.connection_id, connection);
        verifyBinding?.(f.command_id, command);
        bind(f.connection_id, connection);
        bind(f.command_id, command);
        const ref = {connection, command, attempt, room};
        requireEvent(!pending.has(key(ref)), 'duplicate enqueue');
        pending.set(key(ref), ref);
        add({...ref, event:'Enqueued'});
        handler = undefined;
      } else if (f.event === 'room_dequeued') {
        active = [...pending.values()].find(p => p.connection === ids.get(f.connection_id) &&
          p.command === ids.get(f.command_id));
        requireEvent(active, 'unmatched dequeue');
        pending.delete(key(active));
        add({...active, event:'Dequeued'});
      } else if (f.event === 'room_decided') {
        requireEvent(active && ids.get(f.command_id) === active.command && f.player_id, 'unmatched decision');
        verifyBinding?.(f.room_id, active.room);
        bind(f.room_id, active.room);
        bind(f.player_id, active.connection);
        const status = f.status?.toLowerCase();
        requireEvent(['applied','duplicate','rejected','noop'].includes(status), 'unknown decision');
        add({...active, event:'Decided', status});
      } else if (f.event === 'room_cleaned') {
        requireEvent(active && ['emptied','expired'].includes(f.cause), 'unexpected cleanup');
        bind(f.room_id, active.room);
        add({...active, event:'Cleaned', cause:f.cause});
      }
    }
  }
  return { observations: rows, metrics, ready, rebound };
}

const frames = new Set(['HelloAck', 'JoinRoomResult', 'CommandResult', 'LeaveRoomResult',
  'StateUpdate', 'RoomClosed', 'ProtocolError']);

function checkPeer(received, third) {
  const exactly = name => received.filter(r => r.event === name).length === 1;
  if (!exactly('HelloAck') || !exactly('Disconnected')) return false;
  let seq = 0;
  for (const r of received) {
    if (frames.has(r.event) && r.seq !== ++seq) return false;
    if (r.event === 'FIN' && r.seq !== seq) return false;
    if (r.event === 'StateUpdate' && (r.reason === 'sync') !== !!r.command) return false;
  }
  if (third) return exactly('close') && received.some(r => r.code === 'ROOM_FULL');
  const last = received.filter(r => r.seq !== undefined);
  return exactly('FIN') && last.at(-1)?.event === 'FIN' &&
    ['RoomClosed', 'LeaveRoomResult'].includes(last.at(-2)?.event);
}

export function checkRoomCase(id, data) {
  const { observations: rows, metrics, ready, rebound } = data;
  if (!realCases.includes(id) || !ready || !rebound || !Array.isArray(rows) ||
      !['initial','active','final'].every(s => counters.every(k => number(metrics?.[s]?.[k])))) return false;
  const by = name => rows.filter(r => r.event === name);
  const m = metrics.final;
  const connections = id === 'S5-01' || id === 'S5-03' ? 3 : 2;
  if (m.rooms || m.bindings || m.ai_tasks || m.cache_entries || metrics.active.bindings !== 2 ||
      metrics.active.rooms !== 1 || metrics.initial.rooms !== Number(id === 'S5-03' || id === 'S5-04') ||
      m.cleaned !== (id === 'S5-03' ? 2 : 1) || m.enqueued !== m.dequeued ||
      ![m.enqueued,m.dequeued,m.decided,m.cleaned].every((n,i) => by(stages[i]).length === n)) return false;
  const peers = new Set(by('HelloAck').map(r => r.connection));
  if (peers.size !== connections || rows.some((r,i) => r.order !== i+1 || !peers.has(r.connection))) return false;
  for (const peer of peers) {
    if (!checkPeer(rows.filter(r => r.connection === peer), id === 'S5-01' && peer === 'C3')) return false;
  }
  const writes = by('writing');
  const requests = new Map(writes.map(w => [key(w), w]));
  if (requests.size !== writes.length || by('early_fin').length ||
      rows.some(r => r.command && r.event !== 'HelloAck' && !requests.has(key(r)))) return false;
  const attempts = new Map();
  for (const w of writes) {
    const command = w.connection + '/' + w.command;
    if (!w.command || w.attempt !== (attempts.get(command) ?? 0) + 1) return false;
    attempts.set(command, w.attempt);
    const flow = rows.filter(r => key(r) === key(w));
    const end = flow.at(-1);
    const matches = name => flow.filter(r => r.event === name);
    if (matches('sent').length !== 1) return false;
    if (end.code === 'INSTANCE_MISMATCH') {
      if (id !== 'S5-02' || flow.length !== 3 || end.event !== 'ProtocolError') return false;
      continue;
    }
    const route = flow.filter(r => !['sent','Cleaned'].includes(r.event)).map(r => r.event);
    if (route.slice(0,4).join() !== 'writing,HandlerCalled,Enqueued,Dequeued') return false;
    const decision = matches('Decided');
    const reply = flow.filter(r => frames.has(r.event));
    if (reply.length !== 1 || reply[0].order <= matches('Dequeued')[0].order) return false;
    if (reply[0].event === 'CommandResult') {
      if (decision.length !== 1 || decision[0].status !== reply[0].status ||
          decision[0].room !== w.room || decision[0].order > reply[0].order) return false;
    } else if (decision.length) return false;
    if (matches('Cleaned').some(r => w.action !== 'LeaveRoom' || r.room !== w.room)) return false;
  }
  const results = by('CommandResult');
  const has = code => rows.some(r => r.code === code);
  switch (id) {
    case 'S5-01':
      return ['SetReady','EndTurn','PlayCard','SyncState'].every(action =>
        new Set(writes.filter(w => w.action === action).map(w => w.connection)).size === 2) &&
        writes.some(w => w.action === 'StartBattle') &&
        results.some(r => r.round === 2) && results.some(r => ['Victory','Defeat'].includes(r.phase));
    case 'S5-02': {
      const bad = rows.find(r => r.code === 'INSTANCE_MISMATCH');
      return ['DUPLICATE_COMMAND','COMMAND_ID_CONFLICT','ALREADY_JOINED'].every(has) && !!bad &&
        by('StateUpdate').some(r => r.command === bad.command && r.connection === bad.connection && r.attempt === 2);
    }
    case 'S5-03':
      return has('NOT_ROOM_MEMBER') && results.some(r => r.status === 'duplicate' && r.original_revision === 6);
    case 'S5-04':
      return results.length === 2 && results.every(r => requests.get(key(r)).action === 'EndTurn') &&
        results[0].command === results[1].command &&
        results[0].connection !== results[1].connection && results[0].revision === 6 &&
        results[1].revision === 7 && results[1].round === 2;
  }
}

export function beginRealRun(root, integration, selected) {
  const run = 'room-' + Date.now() + '-' + randomUUID().slice(0,8);
  const dir = join(root, 'artifacts/b15-real', run);
  mkdirSync(join(root, 'artifacts/b15-real'), { recursive:true });
  mkdirSync(dir);
  const info = { run, mode:'RoomService', client:revision(root), integration:revision(integration),
    selected, formal:'pending' };
  const save = (file, data) => writeFileSync(join(dir,file+'.json'), JSON.stringify(data,null,2)+'\n',{flag:'wx'});
  save('run',info);
  const reports = [];
  return {
    dir,
    record(id, result) {
      const raw = collect(result.stdout);
      const executed = result.status === 0 && result.stdout.includes('test result: ok. 1 passed');
      const ok = executed && checkRoomCase(id, raw);
      // S5-02 has only admission, sync and leave, none enter Room::apply.
      const notApplicable = id === 'S5-02' ? ['Decided'] : [];
      const summary = { case: id, local: ok ? 'passed' : 'failed', formal: 'pending', notApplicable,
        unobserved: stages.filter(s => !notApplicable.includes(s) && !raw.observations.some(r => r.event === s)) };
      if (!ok) {
        summary.failure = executed ? 'incomplete evidence' : 'room test failed';
        const last = raw.observations.at(-1);
        console.error(id, summary.failure, last?.event, last?.connection, last?.command);
      }
      reports.push(summary);
      save(id,{ ...info,...summary,...raw });
      console.log(id, summary.local, JSON.stringify(raw.metrics.final ?? 'incomplete'));
    },
    finish(success) {
      const ok = success && selected.every(id => reports.some(r => r.case === id && r.local === 'passed'));
      save('result',{...info,result:ok?'passed':'failed',cases:reports,
        a11:Array.from({length:16},(_,i)=>({case:'S5-'+String(i+1).padStart(2,'0'),result:'pending'}))});
      return ok;
    }
  };
}
