// Recheck the independent M03/M04 evidence without creating synthetic timing rows.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarizeDedup } from './summary.mjs';

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function verifyDedup(meta, result, data, csv) {
  check(meta.scope === 'TC-M03/M04 independent' && meta.count === 1000 && meta.total === 5
    && /^a14-[0-9a-f]{16}$/.test(meta.run) && meta.protocol === 'QUIC'
    && meta.endpoint === 'game' && meta.minSpacingMs > 50, 'Wrong run or protocol');
  check(result.closed === true && result.valid === true && result.rounds.length === 5, 'Unfinished run');
  check(result.csvHash === createHash('sha256').update(csv).digest('hex'), 'CSV digest mismatch');
  const metrics = summarizeDedup(csv);
  check(metrics.run_id === meta.run && metrics.valid, 'A pair was rejected or changed state');
  const rows = csv.trimEnd().split(/\r?\n/).slice(1);
  check(rows.length === 10000 && data.length === 5000, 'Incomplete sample count');
  const fields = 'round,index,session,battle,intent,before,after,repeat,result,repeated,original,commits,extra';
  let revision, battle;
  for (const [i, row] of data.entries()) {
    const round = Math.floor(i / 1000) + 1, index = i % 1000 + 1;
    if (index === 1) { revision = 5; battle = 1; }
    check(Object.keys(row).join() === fields && row.round === round && row.index === index
      && row.intent === i + 1 && [round * 2 - 1, round * 2].includes(row.session), 'Pair identity mismatch');
    check([battle, battle + 1].includes(row.battle) && Number.isSafeInteger(row.before)
      && row.before >= revision && row.after === row.before + 1 && row.repeat === row.after
      && row.commits === 1 && row.extra === 0 && row.result === 'applied'
      && row.repeated === 'duplicate' && row.original === row.result, 'Invalid state change');
    const key = [meta.run, round, index, 'Q' + row.intent];
    check(rows[i*2] === [...key, 'unique', row.result, '', row.before, row.after, false].join(',')
      && rows[i*2+1] === [...key, 'duplicate', row.repeated, row.original, row.after, row.repeat, false].join(','),
    'CSV differs from observed pair');
    battle = row.battle;
    revision = row.after;
    if (index === 1000) {
      const end = result.rounds[round - 1];
      check(end.round === round && end.count === index && end.revision === revision && end.battles === battle
        && battle > 1 && end.connections === 2 && end.frames >= 3000, 'Round summary mismatch');
    }
  }
  return metrics;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = process.argv[2];
  const read = file => readFileSync(join(dir, file), 'utf8');
  const report = verifyDedup(JSON.parse(read('meta.json')), JSON.parse(read('result.json')),
    read('pairs.jsonl').trimEnd().split(/\r?\n/).map(line => JSON.parse(line)), read('dedup.csv'));
  console.log(JSON.stringify(report, null, 2));
}
