import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { playOne, scene } from './actions.mjs';

const node = (page, id) => page.locator('[data-node="' + id + '"]');
const complete = page => expect(node(page, 'receipt')).toHaveAttribute('data-state', 'passed');

async function observe(page) {
  const sent = [], received = [];
  page.on('websocket', ws => {
    ws.on('framesent', frame => sent.push(JSON.parse(frame.payload)));
    ws.on('framereceived', frame => received.push(JSON.parse(frame.payload)));
  });
  await page.goto('/');
  await page.selectOption('#animation-speed', '4');
  return { sent, received };
}

async function exported(page) {
  const download = page.waitForEvent('download');
  await page.click('#export-events');
  const data = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  expect(JSON.stringify(data)).not.toMatch(/self_hand|draw_pile|private_key|traffic_secret|-----BEGIN|card_instance_id/);
  return data.traces;
}

// Check every clickable step, including skipped nodes and all four lesson tabs.
async function checkExplanations(page) {
  const messages = await page.evaluate(() => {
    const texts = ['#scene-dialog', '#scene-description', '#experiment-strip', '#flow-panel']
      .map(selector => document.querySelector(selector).textContent);
    const detail = () => document.querySelector('.node-explanation').innerText;
    for (const button of document.querySelectorAll('#flow-nodes .flow-node')) {
      button.click();
      texts.push(detail());
      if (button.dataset.state === 'waiting' || button.dataset.state === 'teaching') {
        if (!document.querySelector('#node-observation').hidden) throw Error(button.dataset.node);
      }
      for (const tab of document.querySelectorAll('#lesson-topics:not([hidden]) button')) {
        tab.click();
        texts.push(detail());
      }
    }
    return texts;
  });
  for (const text of messages) {
    expect(text).not.toMatch(/这里只是|这里是原理示意|仅(?:为|反映|适用)|只适用|没有(?:记录|提供|创建)|不代表|不能代替|不是 TLS|仍为教学|只收到提示/);
  }
}

// Compare the real v1 receipt with both the visible path and the exported event IDs.
async function comparePlay(page, received) {
  await complete(page);
  const trace = (await exported(page)).at(-1);
  const reply = received.findLast(m => m.command_id === trace.command_id);
  expect(trace.events.filter(e => e.source === 'server_runtime')).toEqual(reply.payload.events);
  expect(trace.events.filter(e => e.source === 'teaching_model').map(e => e.node)).toEqual(['transport_protect']);
  const rows = await page.locator('#flow-nodes .flow-node').evaluateAll(els => els.map(el => ({
    id: el.dataset.node, state: el.dataset.state, source: el.querySelector('.node-source').textContent,
  })));
  for (const row of rows) {
    const event = trace.events.find(e => e.node === row.id);
    if (!event) {
      expect(row.state, row.id).toBe('waiting');
      continue;
    }
    expect(row.state, row.id).toBe(event.source === 'teaching_model' ? 'teaching' : event.outcome);
    expect(row.source).toContain({ client_runtime: '客户端事件', server_runtime: '服务端事件', teaching_model: '教学示意' }[event.source]);
    if (event.code) expect(row.source).toContain(event.code);
  }
  expect(rows.filter(r => r.state !== 'waiting').map(r => r.id)).toEqual(trace.events.map(e => e.node));
  return trace;
}

test('EXP-01 | confidentiality lessons never become observed algorithms or send extra frames', async ({ page }) => {
  const { sent, received } = await observe(page);
  await page.click('#quick-start');
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await playOne(page);
  const before = sent.length;
  const normal = await comparePlay(page, received);
  expect(normal.status).toBe('applied');
  await expect(node(page, 'state_commit')).toHaveAttribute('data-state', 'passed');
  await node(page, 'transport_protect').click();
  await expect(node(page, 'transport_protect')).not.toHaveClass(/passed/);
  await expect(page.locator('#explanation-label')).toContainText('教学示意');
  for (const [topic, explanation] of [['TLS 1.3', '信任链'], ['X25519', '临时公钥'], ['HKDF', '不同方向'], ['AES-256-GCM', '完整性']]) {
    await page.getByRole('button', { name: topic, exact: true }).click();
    await expect(page.locator('#node-explanation')).toContainText(explanation);
    await expect(page.locator('#node-observation')).toBeHidden();
    await expect(page.locator('#node-observation')).toBeEmpty();
  }
  expect(sent).toHaveLength(before);
  expect(await exported(page)).toEqual([normal]);
  await page.locator('#flow-panel').screenshot({ path: 'artifacts/screenshots/teaching-topics.png' });
  await checkExplanations(page);
});

test('EXP-02 | two actual probe failures show the correct origin, code and event ID', async ({ page }) => {
  const { sent, received } = await observe(page);
  await scene(page, 'cert');
  for (const [kind, code] of [['untrusted', 'DEPTH_ZERO_SELF_SIGNED_CERT'], ['hostname', 'ERR_TLS_CERT_ALTNAME_INVALID']]) {
    if (kind === 'hostname') {
      await page.selectOption('#certificate-case', kind);
      await page.click('#run-certificate');
    }
    await complete(page);
    const result = received.findLast(m => m.type === 'CertificateResult');
    const trace = (await exported(page)).at(-1);
    expect(trace.command_id).toBe(result.command_id);
    expect(trace.events.find(e => e.node === 'certificate_verify')).toMatchObject({
      event_id: result.payload.event_id, executor: 'node_tls_probe', outcome: 'rejected', code,
    });
    const cert = node(page, 'certificate_verify');
    await expect(cert).toHaveAttribute('data-state', 'rejected');
    await expect(cert.locator('.node-source')).toHaveText('服务端 TLS 探针 · ' + code);
    await expect(node(page, 'state_commit')).toHaveCount(0);
    await checkExplanations(page);
  }
  expect(sent.map(m => m.type)).toEqual(['Hello', 'CertificateProbe', 'CertificateProbe']);
});

test('EXP-03 | replay reads the same trace, resend creates a second attempt without rule or commit highlights', async ({ page }) => {
  const { sent, received } = await observe(page);
  await scene(page, 'duplicate_request');
  await playOne(page);
  const first = await comparePlay(page, received);
  const count = sent.length;
  await page.click('#replay-animation');
  await complete(page);
  expect(sent).toHaveLength(count);
  expect(await exported(page)).toEqual([first]);
  await page.evaluate(() => {
    window.visited = [];
    new MutationObserver(() => {
      const active = document.querySelector('.flow-node.active');
      if (active) window.visited.push(active.dataset.node);
    }).observe(document.querySelector('#flow-nodes'), { subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  await page.click('#run-duplicate');
  const second = await comparePlay(page, received);
  expect(second.command_id).toBe(first.command_id);
  expect(second.attempt_id).not.toBe(first.attempt_id);
  expect(second.status).toBe('duplicate');
  expect(sent).toHaveLength(count + 1);
  expect(sent.at(-1)).toEqual(sent.at(-2));
  expect(await page.evaluate(() => window.visited)).toEqual(second.events.map(e => e.node));
  await expect(node(page, 'dedup').locator('.node-state')).toHaveText('重复');
  await expect(node(page, 'state_commit')).toHaveAttribute('data-state', 'waiting');
  await checkExplanations(page);
});

test('EXP-04 | all three forged fields end at decode, then show only the receipt', async ({ page }) => {
  const { received } = await observe(page);
  await scene(page, 'forged_value');
  for (const field of ['damage', 'energy', 'hp']) {
    await page.selectOption('#forged-field', field);
    await page.click('#run-forged');
    const trace = await comparePlay(page, received);
    expect(trace.code).toBe('UNKNOWN_FIELD');
    expect(trace.events.slice(-2).map(e => e.node)).toEqual(['decode', 'receipt']);
    await expect(node(page, 'decode')).toHaveAttribute('data-state', 'rejected');
    await expect(node(page, 'rule_check')).toHaveAttribute('data-state', 'waiting');
    await checkExplanations(page);
  }
});

test('player fixture | a transport timeout is inconclusive, never a certificate success or rejection', async ({ page }) => {
  const { sent } = await observe(page);
  // Isolated renderer input, not part of the measured TLS controls above.
  await page.evaluate(async () => {
    const player = await import('/visualization/player.mjs');
    const command_id = crypto.randomUUID();
    const step = (node, sequence) => ({ event_id: crypto.randomUUID(), trace_id: command_id, command_id, source: 'client_runtime', producer: 'client', sequence, node, outcome: 'passed', explanation_key: node + '.passed', code: null, evidence_ref: null });
    player.startAttempt({ command_id }, 'test', true);
    player.markSent({ command_id });
    player.applyTrace({
      kind: 'command', connection_trace_id: crypto.randomUUID(), server_instance_id: null, connection_id: null,
      trace_id: command_id, command_id, attempt_id: crypto.randomUUID(), request_type: 'CertificateProbe',
      result: 'CertificateResult', revision: null, summarized: false,
      steps: [step('serialize', 0), step('transport_send', 1), step('receipt', 2)],
    });
    player.applyCertificateResult({ verified: false, blocked: false, code: 'PROBE_TIMEOUT', executor: 'node_tls_probe', event_id: crypto.randomUUID() }, command_id);
  });
  await complete(page);
  await expect(page.locator('#trace-status')).toHaveText('结果未判定');
  const cert = node(page, 'certificate_verify');
  await expect(cert.locator('.node-state')).toHaveText('未判定');
  await expect(cert).not.toHaveClass(/passed|rejected/);
  await cert.click();
  await expect(page.locator('#node-observation')).toHaveText('连接超时，请重试。');
  expect(sent).toHaveLength(0);
});
