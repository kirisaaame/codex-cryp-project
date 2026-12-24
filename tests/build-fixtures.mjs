// 生成 tests/fixtures/ 下的固定测试数据与预期裁决表。
// 用法：node tests/build-fixtures.mjs（规则或数值变更后重跑；npm test 会校验文件与当前实现一致）
import { mkdirSync, writeFileSync } from 'node:fs';
import { STATES, VERDICTS, buildState, buildSnapshots, buildEvents, runVerdict } from './scenarios.mjs';

const directory = new URL('./fixtures/', import.meta.url);
mkdirSync(directory, { recursive: true });
const write = (name, data) => {
  writeFileSync(new URL(`${name}.json`, directory), `${JSON.stringify(data, null, 2)}\n`);
  console.log(`写入 tests/fixtures/${name}.json`);
};

for (const [id, spec] of Object.entries(STATES)) {
  write(id, { id, ruleset: 'coop-demo-v1', seed: spec.seed, description: spec.description, state: buildState(id) });
}

write('verdicts', {
  ruleset: 'coop-demo-v1',
  generated_by: 'tests/build-fixtures.mjs',
  cases: VERDICTS.map(v => ({ id: v.id, fixture: v.fixture, description: v.description, expected: runVerdict(v) })),
});

write('snapshots', buildSnapshots());
write('events', buildEvents());
