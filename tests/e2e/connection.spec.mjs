import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { matches } from '../../protocol/schema.mjs';
import { playOne } from './actions.mjs';

const connectionSchema = JSON.parse(await readFile(new URL('../../protocol/connection-event.schema.json', import.meta.url), 'utf8'));
const connNode = (page, id) => page.locator(`[data-conn-node="${id}"]`);
const snapshot = page => page.evaluate(async () => (await import('/visualization/connection.mjs')).connectionSnapshot());

async function exported(page) {
  const download = page.waitForEvent('download');
  await page.click('#export-events');
  return JSON.parse(await readFile(await (await download).path(), 'utf8'));
}

function expectSchema(events) {
  expect(events.map(e => matches(connectionSchema, e))).toEqual(events.map(() => true));
}

// Build a schema-valid connection event for direct renderer tests.
function connEvent(node, outcome, code = null, trace_id = crypto.randomUUID(), sequence = node === 'connection_start' ? 0 : 1, extra = {}) {
  return { event_id: crypto.randomUUID(), trace_id, sequence, source: 'client_runtime', node, outcome, code, ...extra };
}

test('one connection shows one handshake summary and reuses it for later plays; reconnect starts a new trace', async ({ page }) => {
  const sent = [];
  page.on('websocket', ws => ws.on('framesent', frame => sent.push(JSON.parse(frame.payload))));
  await page.goto('/');
  await page.selectOption('#animation-speed', '4');
  await page.locator('#quick-start').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(page.locator('#connection-status')).toHaveText('连接就绪');
  await expect(page.locator('#connection-mode')).toHaveText('本机 WS · 明文');
  await expect(connNode(page, 'connection_start')).toHaveAttribute('data-state', 'entered');
  await expect(connNode(page, 'certificate_verify')).toHaveAttribute('data-state', 'waiting');
  await expect(connNode(page, 'key_exchange')).toHaveAttribute('data-state', 'teaching');
  await expect(connNode(page, 'key_derive')).toHaveAttribute('data-state', 'teaching');
  await expect(connNode(page, 'connection_ready')).toHaveAttribute('data-state', 'passed');
  await expect(page.locator('#connection-summary')).toContainText('协商参数未报告');
  await expect(page.locator('#connection-summary')).toContainText('本机 WS 明文连接');

  const first = await snapshot(page);
  expectSchema(first.events);
  expect(first.status).toBe('ready');
  expect(first.events.map(e => [e.node, e.outcome, e.code, e.sequence, e.source])).toEqual([
    ['connection_start', 'entered', null, 0, 'client_runtime'],
    ['connection_ready', 'passed', null, 1, 'client_runtime'],
  ]);
  expect(first.events[1].negotiated).toEqual({ alpn: null, tls_version: null, group: null, cipher: null });
  const traceLabel = 'CONN ' + first.trace_id.slice(0, 8).toUpperCase();
  await expect(page.locator('#connection-trace-id')).toHaveText(traceLabel);

  // Two plays on the same connection keep the same handshake summary (no second connection_start).
  expect(await playOne(page)).toBe(true);
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  expect(await playOne(page)).toBe(true);
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  const reused = await snapshot(page);
  expect(reused.trace_id).toBe(first.trace_id);
  expect(reused.events).toEqual(first.events);
  await expect(page.locator('#connection-trace-id')).toHaveText(traceLabel);

  // Replaying the play trace never resends frames or changes the connection summary.
  const sentBeforeReplay = sent.length;
  await page.locator('#replay-animation').click();
  await expect(page.locator('[data-node="receipt"]')).toHaveAttribute('data-state', 'passed');
  expect(sent).toHaveLength(sentBeforeReplay);
  expect((await snapshot(page)).events).toEqual(first.events);

  const data = await exported(page);
  expect(data.connection.trace_id).toBe(first.trace_id);
  expect(data.connection.events).toEqual(first.events);
  expectSchema(data.connection.events);
  expect(JSON.stringify(data.connection)).not.toMatch(/self_hand|draw_pile|private_key|traffic_secret|-----BEGIN|card_instance_id/);

  // Switching scene reconnects: a new connection trace_id and a fresh summary.
  await page.locator('[data-scene="duplicate_request"]').click();
  await page.locator('#start-scene').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await expect(page.locator('#connection-status')).toHaveText('连接就绪');
  const second = await snapshot(page);
  expectSchema(second.events);
  expect(second.trace_id).not.toBe(first.trace_id);
  expect(second.events.map(e => e.node)).toEqual(['connection_start', 'connection_ready']);
  await expect(page.locator('#connection-trace-id')).not.toHaveText(traceLabel);
  expect((await exported(page)).connection.trace_id).toBe(second.trace_id);
});

test('a connection timeout is reported as failed and leaves later steps blank, never as a certificate result', async ({ page }) => {
  await page.goto('/');
  const failedTrace = crypto.randomUUID();
  const failed = await page.evaluate(async ({ start, fail }) => {
    const connection = await import('/visualization/connection.mjs');
    connection.applyConnectionEvent(start, 'ws_unencrypted');
    connection.applyConnectionEvent(fail, 'ws_unencrypted');
    return connection.connectionSnapshot();
  }, {
    start: connEvent('connection_start', 'entered', null, failedTrace),
    fail: connEvent('connection_failed', 'rejected', 'timeout', failedTrace),
  });
  expectSchema(failed.events);
  expect(failed.status).toBe('failed');
  expect(failed.code).toBe('timeout');
  expect(failed.events.map(e => [e.node, e.outcome, e.code])).toEqual([
    ['connection_start', 'entered', null], ['connection_failed', 'rejected', 'timeout'],
  ]);
  await expect(page.locator('#connection-status')).toHaveText('连接失败 · 连接超时');
  await expect(connNode(page, 'connection_start')).toHaveAttribute('data-state', 'entered');
  for (const id of ['certificate_verify', 'key_exchange', 'key_derive']) {
    await expect(connNode(page, id)).toHaveAttribute('data-state', 'waiting');
    await expect(connNode(page, id)).not.toHaveClass(/passed|rejected|teaching/);
  }
  await expect(connNode(page, 'connection_ready')).toHaveAttribute('data-state', 'rejected');
  await expect(connNode(page, 'connection_ready').locator('.node-source')).toContainText('timeout');
  await connNode(page, 'connection_ready').click();
  await expect(page.locator('#connection-explanation')).toContainText('连接失败：连接超时');
  await connNode(page, 'key_exchange').click();
  await expect(page.locator('#connection-explanation')).toContainText('后续步骤留空');
  await expect(page.locator('#connection-explanation')).not.toContainText('证书被拒');

  // A transport error during connect is a transport error, not a certificate error.
  const closedTrace = crypto.randomUUID();
  const closed = await page.evaluate(async ({ start, fail }) => {
    const connection = await import('/visualization/connection.mjs');
    connection.applyConnectionEvent(start, 'ws_unencrypted');
    connection.applyConnectionEvent(fail, 'ws_unencrypted');
    return connection.connectionSnapshot();
  }, {
    start: connEvent('connection_start', 'entered', null, closedTrace),
    fail: connEvent('connection_failed', 'rejected', 'transport_error', closedTrace),
  });
  expectSchema(closed.events);
  expect(closed.events.at(-1)).toMatchObject({ node: 'connection_failed', outcome: 'rejected', code: 'transport_error' });
});

test('all four scenarios export both a connection trace and the play or certificate trace', async ({ page }) => {
  await page.goto('/');
  await page.selectOption('#animation-speed', '4');
  const seen = [];

  async function check(kind, expectedTraces) {
    await expect(page.locator('#connection-status')).toHaveText('连接就绪');
    const data = await exported(page);
    expectSchema(data.connection.events);
    expect(data.connection.status).toBe('ready');
    expect(data.connection.events.map(e => e.node)).toEqual(['connection_start', 'connection_ready']);
    expect(data.traces).toHaveLength(expectedTraces);
    seen.push(data.connection.trace_id);
    expect(data.scenario).toBe(kind);
    return data;
  }

  await page.locator('#quick-start').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  expect(await playOne(page)).toBe(true);
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  const normal = await check('normal', 1);
  expect(normal.traces[0].status).toBe('applied');

  await page.locator('[data-scene="cert"]').click();
  await page.locator('#start-scene').click();
  await expect(page.locator('#trace-status')).toHaveText('证书验证已拒绝');
  await expect(page.locator('#experiment-strip')).toContainText('DEPTH_ZERO_SELF_SIGNED_CERT');
  const cert = await check('cert', 1);
  expect(cert.traces[0].status).toBe('blocked');

  await page.locator('[data-scene="duplicate_request"]').click();
  await page.locator('#start-scene').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  expect(await playOne(page)).toBe(true);
  await expect(page.locator('#trace-status')).toHaveText('操作已确认');
  await page.locator('#run-duplicate').click();
  await expect(page.locator('#trace-status')).toHaveText('重复请求已拦截');
  const duplicate = await check('duplicate_request', 2);
  expect(duplicate.traces.map(t => t.status)).toEqual(['applied', 'duplicate']);

  await page.locator('[data-scene="forged_value"]').click();
  await page.locator('#start-scene').click();
  await expect(page.locator('#phase-pill')).toHaveText('玩家行动');
  await page.locator('#run-forged').click();
  await expect(page.locator('#trace-status')).toHaveText('请求已拒绝');
  const forged = await check('forged_value', 1);
  expect(forged.traces[0].code).toBe('UNKNOWN_FIELD');

  expect(new Set(seen).size).toBe(4);
});

test('confirmed negotiated values are shown while unobserved fields stay omitted', async ({ page }) => {
  await page.goto('/');
  const trace_id = crypto.randomUUID();
  const observed = await page.evaluate(async ({ start, ready }) => {
    const connection = await import('/visualization/connection.mjs');
    connection.applyConnectionEvent(start, 'webtransport_quic');
    connection.applyConnectionEvent(ready, 'webtransport_quic');
    return connection.connectionSnapshot();
  }, {
    start: connEvent('connection_start', 'entered', null, trace_id),
    ready: connEvent('connection_ready', 'passed', null, trace_id, 1, { negotiated: { alpn: 'h3', group: 'X25519', cipher: 'TLS_AES_256_GCM_SHA384' } }),
  });
  expectSchema(observed.events);
  expect(observed.events[1].negotiated).toEqual({ alpn: 'h3', tls_version: null, group: 'X25519', cipher: 'TLS_AES_256_GCM_SHA384' });
  await expect(page.locator('#connection-summary')).toContainText('ALPN h3');
  await expect(page.locator('#connection-summary')).toContainText('密钥交换组 X25519');
  await expect(page.locator('#connection-summary')).toContainText('加密套件 TLS_AES_256_GCM_SHA384');
  await expect(page.locator('#connection-summary')).not.toContainText('TLS 版本');
  await connNode(page, 'key_exchange').click();
  await expect(page.locator('#connection-explanation')).toContainText('本次连接报告：X25519');
  await connNode(page, 'key_derive').click();
  await expect(page.locator('#connection-explanation')).toContainText('本次连接报告：TLS_AES_256_GCM_SHA384');
});

test('a stale connection failure cannot overwrite the newer connection summary', async ({ page }) => {
  await page.goto('/');
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const events = [
    connEvent('connection_start', 'entered', null, first),
    connEvent('connection_start', 'entered', null, second),
    connEvent('connection_failed', 'rejected', 'transport_error', first),
    connEvent('connection_ready', 'passed', null, second),
  ];
  const snap = await page.evaluate(async events => {
    const connection = await import('/visualization/connection.mjs');
    for (const event of events) connection.applyConnectionEvent(event, 'ws_unencrypted');
    const s = connection.connectionSnapshot();
    return { status: s.status, code: s.code, nodes: s.events.map(e => e.node), outcomes: s.events.map(e => e.outcome) };
  }, events);
  expect(snap.status).toBe('ready');
  expect(snap.code).toBeNull();
  expect(snap.nodes).toEqual(['connection_start', 'connection_ready']);
  expect(snap.outcomes).toEqual(['entered', 'passed']);
});

test('LAN mode shows the LAN WSS label and local mode keeps the local label', async ({ page }) => {
  await page.goto('/');
  const lan = crypto.randomUUID(), local = crypto.randomUUID();
  const lanEvents = [connEvent('connection_start', 'entered', null, lan), connEvent('connection_ready', 'passed', null, lan)];
  const localEvents = [connEvent('connection_start', 'entered', null, local), connEvent('connection_ready', 'passed', null, local)];
  await page.evaluate(async events => {
    const connection = await import('/visualization/connection.mjs');
    connection.setConnectionMode('lan');
    for (const event of events) connection.applyConnectionEvent(event, 'wss');
  }, lanEvents);
  await expect(page.locator('#connection-mode')).toHaveText('局域网 WSS · TLS 1.3');
  await expect(page.locator('#connection-summary')).toContainText('局域网 WSS（TLS）连接');
  await page.evaluate(async events => {
    const connection = await import('/visualization/connection.mjs');
    connection.setConnectionMode(null);
    for (const event of events) connection.applyConnectionEvent(event, 'wss');
  }, localEvents);
  await expect(page.locator('#connection-mode')).toHaveText('本机 WSS · TLS');
  await expect(page.locator('#connection-summary')).toContainText('本机 WSS（TLS）连接');
});