// A single local Firefox run. Persist fixed fields only, never page exports,
// transport frames or screenshots of player, connection or trace identifiers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createLauncher } from '../../server/experiments/launcher.mjs';
import { project } from '../a-acceptance/trace.mjs';
import { capture } from '../s6/page-observer.mjs';
import { check, released, safe, save } from './check.mjs';

const cases = {
  normal: ['state_commit', 'passed', 'applied'],
  cert_untrusted: ['connection_failed', 'rejected', 'failed'],
  duplicate_request: ['dedup', 'info', 'duplicate'],
  forged_value: ['decode', 'rejected', 'rejected'],
};

function evidence(scenario, summary) {
  const [key, outcome, status] = cases[scenario];
  const cert = scenario === 'cert_untrusted';
  const connection = summary.connection;
  check(summary.transport === 'webtransport_quic' && connection.trace_id &&
    connection.events.every(e => e.trace_id === connection.trace_id && e.source === 'client_runtime') &&
    connection.events.map(e => e.node).join() === 'connection_start,' +
      (cert ? 'connection_failed' : 'connection_ready'), 'connection evidence');
  if (cert) {
    check(summary.scenario === 'cert' && !summary.traces.length && summary.certificate_result === null &&
      connection.status === status && connection.events.at(-1).outcome === outcome, 'generic failure only');
  } else {
    const result = project(summary);
    const trace = summary.traces.at(-1);
    check(!result.diagnosticOnly && !result.sensitiveFindings && result.scenario === scenario &&
      trace.status === status && trace.connection_trace_id === connection.trace_id, 'play evidence');
    for (const [node, source, state] of [[key, 'server_runtime', outcome],
      ['transport_send', 'client_runtime', 'passed'], ['receipt', 'client_runtime', 'passed'],
      ['transport_protect', 'teaching_model', 'info']]) {
      const events = trace.events.filter(e => e.node === node);
      check(events.length === 1 && events[0].source === source && events[0].outcome === state, 'node source');
    }
  }
  return { scenario, key, outcome, status, source: cert ? 'client_runtime' : 'server_runtime' };
}

const titles = ['玩家操作', '消息序列化', '链路加密原理', '消息发送', '消息解析', '连接与权限',
  '重复请求检查', '战斗规则校验', '权威状态提交', '回执与状态同步'];
const connectionTitles = ['开始连接', '服务器身份验证', '临时密钥协商', 'HKDF 密钥派生', '连接就绪'];
async function panel(page, run) {
  const { scenario, alias } = run;
  const cert = scenario === 'cert_untrusted';
  if (!cert) await page.waitForSelector('[data-node="receipt"][data-state="passed"]');
  const { summary, trace, rows } = await capture(page);
  const row = evidence(scenario, summary);
  check(trace === summary.connection.trace_id, 'exported session');
  if (!cert) {
    const last = summary.traces.at(-1);
    const receipt = rows.findLast(r => r.event === 'delivered' && r.data.command_id === last.command_id);
    const event = last.events.find(e => e.node === row.key);
    check(receipt?.data.server_instance_id === run.instance &&
      receipt.data.payload.events?.some(e => e.event_id === event.event_id && e.node === row.key &&
        e.source === row.source && e.outcome === row.outcome), 'receipt source');
  }
  const copy = structuredClone(summary);
  const target = cert ? copy.connection : copy.traces.at(-1);
  target.events = target.events.filter(e => e.node !== row.key);
  assert.throws(() => evidence(scenario, copy));
  if (!cert) {
    const fake = structuredClone(summary);
    fake.traces.at(-1).events.find(e => e.node === row.key).source = 'teaching_model';
    assert.throws(() => evidence(scenario, fake));
  }
  const holder = page.locator(cert ? '#connection-nodes' : '#flow-nodes');
  const nodes = await holder.locator(':scope > button').evaluateAll(buttons => buttons.map(b => ({
    node: b.dataset.node ?? b.dataset.connNode, state: b.dataset.state,
    title: b.querySelector('.node-title').textContent, source: b.querySelector('.node-source').textContent,
    symbol: b.querySelector('.node-state').textContent,
  })));
  check(nodes.length === (cert ? connectionTitles : titles).length &&
    nodes.every((n, i) => n.title === (cert ? connectionTitles : titles)[i]), 'panel titles');
  const state = name => nodes.find(n => n.node === name)?.state;
  check(nodes.every(n => /^(?:(?:客户端事件|服务端事件|教学示意)(?: · (?:DUPLICATE_COMMAND|UNKNOWN_FIELD|transport_error|unknown))?)?$/.test(n.source)
    && ['✓', '×', '提示', '重复', '进入', '示意', '·'].includes(n.symbol)), 'panel allowlist');
  const expected = cert ? 'connection_ready' : row.key;
  check(state(expected) === row.outcome && nodes.find(n => n.node === expected).source.startsWith(
    cert ? '客户端事件' : '服务端事件'), 'displayed source');
  const waiting = cert ? ['certificate_verify', 'key_exchange', 'key_derive'] :
    scenario === 'forged_value' ? ['authorize', 'dedup', 'rule_check', 'state_commit'] :
    scenario === 'duplicate_request' ? ['rule_check', 'state_commit'] : [];
  check(waiting.every(name => state(name) === 'waiting') &&
    (cert || state('transport_protect') === 'teaching'), 'unobserved nodes');
  // Only the node list, excluding the adjacent TRACE / CONN header.
  const text = nodes.map(n => n.title + n.source + n.symbol).join('');
  check((await holder.textContent()).replace(/\s/g, '') === text.replace(/\s/g, '') &&
    !await holder.locator('img, canvas, video, iframe').count(), 'unexpected panel content');
  await holder.scrollIntoViewIfNeeded();
  const rect = await holder.boundingBox();
  const viewport = page.viewportSize();
  check(rect && rect.width > 0 && rect.height > 0 && rect.x >= 5 &&
    rect.x + rect.width + 5 <= viewport.width && rect.y >= 0 &&
    rect.y + rect.height <= viewport.height, 'panel clipped');
  // Include the focus outline and rightmost glyphs in the panel's horizontal
  // padding. Do not extend vertically into the header or the controls.
  const clip = { ...rect, x: rect.x - 5, width: rect.width + 10 };
  const png = await page.screenshot({ path: 'artifacts/b17/' + alias + '/nodes.png', clip, animations: 'disabled' });
  return { alias, ...row, waiting, teaching: cert ? [] : ['transport_protect'], missingRejected: true,
    screenshot_sha256: createHash('sha256').update(png).digest('hex') };
}

export async function review(browser, candidate, fixed) {
  const { game, certificate } = await import('./page.mjs');
  const rows = [];
  const inspect = async (page, run) => {
    await page.setViewportSize({ width: 1600, height: 1100 });
    await page.bringToFront();
    rows.push(await panel(page, run));
  };
  for (const scenario of Object.keys(cases)) {
    if (['duplicate_request', 'forged_value'].includes(scenario)) {
      await fixed(browser, scenario, inspect);
      continue;
    }
    const lines = [];
    const owner = createLauncher((key, line) => lines.push(line));
    try {
      const run = await owner.start(scenario);
      const stop = async () => {
        await owner.stop();
        const life = await run.closed;
        check(life.expected, 'review cleanup');
        await released(life);
      };
      const data = scenario === 'normal' ?
        await (await game(browser, run, inspect)).finish(lines, stop) :
        await certificate(browser, run, lines, stop, inspect);
      await save(run.alias, { candidate, lifecycle: await run.closed, data });
    } finally { await owner.stop(); }
  }
  assert.deepEqual(rows.map(r => r.scenario), Object.keys(cases));
  check(new Set(rows.map(r => r.alias)).size === rows.length, 'reused review alias');
  for (const row of rows) {
    const report = JSON.parse(await readFile('artifacts/b17/' + row.alias + '/result.json', 'utf8'));
    assert.deepEqual(report.candidate, candidate);
    const image = await readFile('artifacts/b17/' + row.alias + '/nodes.png');
    assert.equal(createHash('sha256').update(image).digest('hex'), row.screenshot_sha256);
    check(report.alias === row.alias && report.lifecycle.alias === row.alias &&
      report.lifecycle.scenario === row.scenario && report.lifecycle.expected, 'review ownership');
  }
  const path = 'artifacts/b17/' + rows[0].alias + '/review.json';
  const json = safe({ candidate, firefox: browser.version(), rows });
  await writeFile(path, json, { flag: 'wx' });
  assert.equal(await readFile(path, 'utf8'), json);
  console.log('S7 review', rows[0].alias, 'four paths and missing-event checks passed');
}
