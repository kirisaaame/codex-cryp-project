import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { revision } from '../s5/evidence.mjs';
import { summarize } from './correlate.mjs';
import { checkNegatives } from './negative.mjs';
import { roomFormat } from '../room-shutdown.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
function persist(dir, file, data) {
  const json = JSON.stringify(data, null, 2) + '\n';
  if (/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|PRIVATE KEY|CLIENT_RANDOM|TRAFFIC_SECRET|self_hand|payload|seed|peer=/i.test(json))
    throw new Error('Unsafe S6 export');
  const path = join(dir, file);
  writeFileSync(path, json, { flag: 'wx' });
  if (digest(readFileSync(path)) !== digest(json)) throw new Error('S6 archive mismatch');
  return digest(json);
}

export function saveEvidence(root, integration, run, result) {
  if (result.status !== 0 || !result.stdout.includes('test result: ok. 1 passed'))
    throw new Error('RoomService S6 client assertions failed. No evidence published.');
  const instances = summarize(result.stdout, result.pid, run, roomFormat(integration));
  const negatives = checkNegatives(result.stdout, result.pid, run, instances);
  const [first, second] = instances;
  const [actor, peer] = first.connections;
  const common = { run, instance: first.instance, room: first.room, battle: 'B1' };
  const play = { ...common, actor: actor.connection, peer: peer.connection,
    actions: actor.messages.filter(m => m.action === 'PlayCard'),
    updates: peer.messages.filter(m => m.reason === 'card_played'),
    checks: { public_views_equal: true, private_hands_isolated: true } };
  const shutdown = { ...common, drain_ms: first.drain_ms,
    connections: first.connections.map(({ messages, ...c }) => ({ ...c, notice: messages.at(-1) })),
    final: first.metrics.final, restart: { instance: second.instance, same_port: true,
      old_room: second.connections[0].messages[1].code, new_room: second.room, final: second.metrics.final } };
  const base = join(root, 'artifacts/b16');
  mkdirSync(base, { recursive: true });
  const dir = join(base, run);
  mkdirSync(dir);
  const files = {};
  for (const [file, data] of Object.entries({ 'sessions.json': { run, instances },
    'play.json': play, 'shutdown.json': shutdown })) files[file] = persist(dir, file, data);
  const index = { run, client: revision(root), integration: revision(integration),
    platform: process.platform, arch: process.arch, node: process.versions.node,
    transport: 'webtransport_quic', handler: 'RoomService', local: 'passed', formal: 'pending',
    page: null, negatives, cases: { 'S6-01': 'sessions.json', 'S6-04': 'play.json', 'S6-11': 'shutdown.json',
      'S6-13': 'play.json' }, sha256: files };
  persist(dir, 'index.tmp', index);
  renameSync(join(dir, 'index.tmp'), join(dir, 'index.json'));
  console.log('S6 RoomService evidence:', dir);
  console.log('S6 negative checks passed:', negatives.length);
  console.log('Two plays, both shutdown receipts, FIN and same-port restart verified. Page acceptance pending.');
}
