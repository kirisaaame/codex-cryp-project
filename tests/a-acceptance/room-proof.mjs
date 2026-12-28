// Run from a combined checkout. The candidate supplies the page observer and Rust crates.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const cwd = process.cwd();
const { expect } = createRequire(join(cwd, 'package.json'))('@playwright/test');
const out = resolve(process.env.A_ROOM_OUTPUT || 'artifacts/a-room-proof');
mkdirSync(out, { recursive: true });
function build() {
  const work = mkdtempSync(join(out, 'build-'));
  const source = fileURLToPath(new URL('./room-probe.rs', import.meta.url));
  copyFileSync(join(cwd, 'Cargo.lock'), join(work, 'Cargo.lock'));
  writeFileSync(join(work, 'Cargo.toml'), `[workspace]
[package]
name = "a-room-probe"
version = "0.1.0"
edition = "2024"
publish = false
[[bin]]
name = "a-room-probe"
path = ${JSON.stringify(source)}
[dependencies]
anyhow = "1"
serde_json = "1"
tokio = {version = "1", features = ["macros", "rt-multi-thread", "sync", "time"]}
${['sgl-room', 'sgl-transport'].map(name =>
    name + ' = {path = ' + JSON.stringify(join(cwd, 'crates', name)) + '}').join('\n')}
`);
  const target = resolve(process.env.CARGO_TARGET_DIR || join(out, 'target'));
  for (const args of [['build', '--offline'], ['clippy', '--frozen', '--', '-D', 'warnings']]) {
    const result = spawnSync('cargo', args, {
      cwd: work, env: { ...process.env, CARGO_TARGET_DIR: target }, stdio: 'inherit', windowsHide: true,
    });
    assert.equal(result.status, 0, 'A probe build failed');
  }
  return join(target, 'debug', process.platform === 'win32' ? 'a-room-probe.exe' : 'a-room-probe');
}

const binary = build();

const load = path => import(pathToFileURL(join(cwd, path)));
const { withFirefox } = await load('prototypes/quic-echo/firefox.mjs');
const { serveStatic } = await load('server/static.mjs');
const { origin } = await load('server/loopback-https.mjs');
const { playOne } = await load('tests/e2e/actions.mjs');
const { observe, view } = await load('tests/s6/page-observer.mjs');
const fixture = JSON.parse(readFileSync('tests/fixtures/F-NORMAL.json', 'utf8')).state;
let step;

const frames = (page, event, type) => page.evaluate(([event, type]) =>
  window.b16.sessions.at(-1).rows.filter(r => r.event === event && (!type || r.data.type === type))
    .map(r => r.data), [event, type]);
const received = (p, t) => frames(p, 'decoded', t);
const sent = (p, t) => frames(p, 'sent', t);
const snap = async p => (await view(p)).snapshot;
const wait = fn => expect.poll(fn, { timeout: 15000 }).toBe(true);
const one = rows => { assert.equal(rows.length, 1); return rows[0]; };
const shot = (p, id, name) => p.locator('#' + id).screenshot({ path: join(out, name + '.png') });
const scene = (p, name) => p.screenshot({
  path: join(out, name + '.png'), fullPage: true, maskColor: '#29353b',
  mask: [p.locator('#hand, #room-code-label, #connection-trace-id, #trace-id, #battle-id-label')],
});
async function sync(pages, rev) {
  for (const p of pages) await wait(async () => {
    const v = await view(p);
    return v.connected && !v.busy && v.snapshot?.revision === rev;
  });
  const [a, b] = await Promise.all(pages.map(snap));
  const visible = ({ self_hand, viewer_player_id, ...common }) => common;
  assert.notEqual(a.viewer_player_id, b.viewer_player_id);
  assert.deepEqual(visible(a), visible(b));
  for (const [self, peer] of [[a, b], [b, a]]) {
    assert(self.self_hand.length > 0);
    for (const card of self.self_hand) assert(!JSON.stringify(peer).includes(card.card_instance_id));
  }
}

async function targets(ctx, lines) {
  step = 'join fixed seats';
  const pages = [];
  for (const name of ['甲', '乙']) {
    const p = await ctx.newPage();
    pages.push(p);
    await p.goto(origin + '/?room=' + fixture.room_id);
    await p.fill('#player-name', name);
    await p.click('#room-form button[type=submit]');
    await expect(p.locator('#phase-pill')).toHaveText('玩家行动');
  }
  const [host, peer] = pages;
  await sync(pages, 5);
  const opening = await snap(host);
  const choose = async id => {
    const card = opening.self_hand.find(c => c.definition_id === id);
    assert(card);
    await host.click('[data-card="' + card.card_instance_id + '"]');
  };
  step = 'cancel';
  const plays = () => sent(host, 'PlayCard');
  await choose('spark_strike');
  for (const seat of ['self', 'peer']) {
    await host.locator('#' + seat + '-target').click({ force: true });
    await expect(host.locator('#enemy-target')).toHaveClass(/chosen-target/);
  }
  await scene(host, '04-unavailable');
  await host.click('#cancel-card');
  await expect(host.locator('#trace-status')).toHaveText('等待玩家操作');
  await choose('field_mend');
  for (const seat of ['self', 'peer']) {
    await host.click('#' + seat + '-target');
    await expect(host.locator('#' + seat + '-target')).toHaveClass(/chosen-target/);
  }
  await host.click('#cancel-card');
  await expect(host.locator('#confirm-card')).toBeHidden();
  const cancelledSends = (await plays()).length;
  assert.equal(cancelledSends, 0);
  let commits = 0;
  const revisions = [opening.revision], codes = [];
  for (const [i, card] of ['spark_strike', 'field_mend', 'spark_strike'].entries()) {
    step = 'play ' + (i + 1);
    await choose(card);
    if (i < 2) {
      // The UI forbids these choices. Inject only a target in the test tab.
      // Confirm, command serialization, QUIC, adjudication and rendering stay real.
      const forbidden = i ? ['enemy'] : ['self', 'peer'];
      for (const seat of forbidden) {
        await expect(host.locator('#' + seat + '-target')).not.toHaveClass(/targetable/);
      }
      if (i) await host.click('#self-target');
      await host.evaluate(async heal => {
        const { state } = await import('/game/view.mjs');
        state.target = heal
          ? { kind: 'enemy', entity_id: state.snapshot.enemy.entity_id }
          : { kind: 'self', entity_id: state.snapshot.viewer_player_id };
      }, i === 1);
    }
    await host.click('#confirm-card');
    await wait(async () => (await received(host, 'CommandResult')).length === i + 1);
    const request = (await plays())[i];
    const reply = one((await received(host, 'CommandResult')).filter(m => m.command_id === request.command_id));
    const ok = i === 2;
    assert.equal(reply.payload.status, ok ? 'applied' : 'rejected');
    if (!ok) assert.equal(reply.payload.code, 'INVALID_TARGET');
    codes.push(reply.payload.code ?? reply.payload.status);
    const events = reply.payload.events.filter(e => e.node === 'state_commit');
    assert.equal(events.length, Number(ok));
    if (ok) assert.equal(events[0].source, 'server_runtime');
    commits += events.length;
    const decision = one(lines.filter(l => l.startsWith('event=room_decided ') &&
      l.includes('room_id=' + opening.room_id + ' player_id=' + opening.viewer_player_id +
        ' command_id=' + request.command_id + ' ')));
    assert(decision.includes(ok ? 'status=Applied' : 'status=Rejected') && (ok || decision.includes('INVALID_TARGET')));
    await sync(pages, ok ? 6 : 5);
    revisions.push((await snap(host)).revision);
    await expect(host.locator('#revision-label')).toContainText('REV ' + revisions.at(-1));
    await shot(host, 'revision-label', '04-rev-' + i);
    if (!ok) {
      await expect(host.locator('#notice-text')).toContainText('不能选择这个目标');
      await shot(host, 'notice-text', '04-rejected-' + i);
    }
    await scene(host, '04-after-' + i);
  }
  step = 'peer push';
  const updates = await received(peer, 'StateUpdate');
  assert.equal(one(updates).payload.snapshot.revision, 6);
  assert.equal(updates[0].payload.reason, 'card_played');
  assert.equal((await plays()).length, 3);
  await shot(peer, 'revision-label', '04-peer');
  return { pages, result: { cancelledSends, commits, peerUpdates: updates.length, publicViewsMatch: true,
    leakedCards: 0, rejectedDelta: revisions[2] - revisions[0], recovered: revisions[3] === 6 },
    detail: { revisions, codes, injectedTargets: 2 } };
}

async function teammate(ctx, lines, samples) {
  step = 'quick start';
  const p = await ctx.newPage();
  const name = '回声 · AI 队友';
  await p.goto(origin);
  await p.click('#room-button');
  await p.fill('#player-name', name);
  await p.locator('#room-dialog [data-close="room-dialog"]').first().click();
  await p.click('#quick-start');
  const phase = p.locator('#phase-pill');
  await expect(phase).toHaveText('玩家行动');
  const opening = await snap(p);
  const bot = one(await received(p, 'ControlResult')).payload.bot_player_id;
  const human = opening.viewer_player_id;
  const scenario = one(await sent(p, 'QuickStart')).scenario;
  assert.equal(scenario, 'normal');
  assert(bot && human && bot !== human && opening.players.length === 2);
  for (const id of [human, bot]) {
    assert.equal(one(opening.players.filter(row => row.player_id === id)).display_name, name);
  }
  await expect(p.locator('#peer-name')).toContainText('SERVER BOT');
  const botLabel = p.locator('#peer-name');
  await expect(p.locator('#self-name')).toContainText(name);
  assert(await p.evaluate(async id => (await import('/game/view.mjs')).state.botPlayerId === id, bot));
  await shot(p, 'peer-name', '07-peer');
  await scene(p, '07-same-name');
  step = 'AI actions';
  const sentBefore = (await sent(p)).length;
  await p.click('#end-turn');
  await wait(async () => (await snap(p)).round === 2 && !(await view(p)).busy);
  assert.deepEqual((await sent(p)).slice(sentBefore).map(m => m.type), ['EndTurn']);
  const log = (await snap(p)).public_log.filter(e => e.actor_id === bot);
  assert(log.some(e => e.kind === 'card_played') && log.some(e => e.kind === 'end_turn'));
  for (let turn = 0; turn < 24; turn++) {
    const before = await snap(p);
    if (before.phase === 'Victory') break;
    assert.equal(before.phase, 'PlayerPhase');
    for (let n = 0; n < 10; n++) {
      if (!await playOne(p) || (await snap(p)).phase !== 'PlayerPhase') break;
    }
    if ((await snap(p)).phase !== 'PlayerPhase') break;
    await p.click('#end-turn');
    await wait(async () => {
      const { busy, snapshot: s } = await view(p);
      return !busy && (s.round !== before.round || s.phase !== 'PlayerPhase');
    });
  }
  await expect(phase).toHaveText('战斗胜利');
  await shot(p, 'phase-pill', '07-end');
  await scene(p, '07-victory');
  const updates = await received(p, 'StateUpdate');
  const botPlays = updates.filter(m => {
    const s = m.payload.snapshot;
    assert.equal(s.viewer_player_id, human);
    return m.payload.reason === 'card_played' && s.public_log.some(e =>
      e.actor_id === bot && e.revision === s.revision);
  });
  assert(botPlays.length > 0);
  const commands = (await sent(p)).filter(m => ['PlayCard', 'EndTurn'].includes(m.type));
  assert(commands.some(m => m.type === 'EndTurn'));
  let impersonations = 0;
  for (const m of commands) {
    const decision = one(lines.filter(l => l.startsWith('event=room_decided ') &&
      l.includes(' command_id=' + m.command_id + ' ')));
    if (!decision.includes('player_id=' + human + ' ')) impersonations++;
  }
  assert.equal(impersonations, 0);
  const peak = Math.max(...samples.map(m => m.tasks));
  assert(peak > 0);
  step = 'restart';
  await p.click('#restart-battle');
  await wait(async () => {
    const s = await snap(p);
    return s.phase === 'PlayerPhase' && s.lobby_generation === opening.lobby_generation + 1 &&
      s.room_id === opening.room_id && !!s.battle_id && s.battle_id !== opening.battle_id;
  });
  await expect(botLabel).toContainText('SERVER BOT');
  step = 'exit';
  const hello = one(await received(p, 'HelloAck'));
  await p.click('#leave-game');
  const leaving = performance.now();
  await p.click('#confirm-leave');
  await expect(p.locator('#notice-text')).toContainText('已离开');
  const left = await view(p);
  assert(!left.connected && !left.snapshot);
  await shot(p, 'notice-text', '07-exit');
  await wait(() => {
    const m = samples.at(-1);
    return m.cleaned === 1 && !m.rooms && !m.bindings && !m.tasks && !m.cache;
  });
  const last = samples.at(-1);
  const observedAfterMs = Math.ceil(performance.now() - leaving);
  return { pages: [p], hello, result: { scenario, sameName: true, botById: true, impersonations,
    botActed: botPlays.length > 0, victory: true, restarted: true, remainingTasks: last.tasks },
    detail: { botPlays: botPlays.length, peak, last, observedAfterMs, beforeShutdown: true } };
}

async function run(browser, id) {
  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(9000);
  const counts = await observe(ctx, cwd, 'A-' + id);
  const lines = [], samples = [];
  const env = { ...process.env };
  delete env.SSLKEYLOGFILE;
  const child = spawn(binary, [id], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', line => {
    lines.push(line);
    if (line.startsWith('event=sample ')) {
      samples.push(Object.fromEntries(line.split(' ').slice(1).map(p => {
        const [name, value] = p.split('=');
        return [name, Number(value)];
      })));
    }
  });
  let data, hellos, code;
  try {
    step = 'bind';
    await wait(() => lines.includes('event=ready url=https://localhost:4433/game'));
    data = await (id === '04' ? targets : teammate)(ctx, lines, samples);
    step = 'transport';
    hellos = data.hello ? [data.hello] : await Promise.all(data.pages.map(async p => one(await received(p, 'HelloAck'))));
    for (const p of data.pages) await expect(p.locator('#transport-tag')).toContainText('QUIC');
    await ctx.close();
    await wait(() => lines.filter(l => l.includes(' event=udp ')).length === hellos.length);
  } finally {
    const timeout = setTimeout(() => child.kill(), 9000);
    try {
      child.stdin.end('stop\n');
      code = await closed;
    } finally {
      clearTimeout(timeout);
      await ctx.close();
    }
  }
  assert.equal(code, 0);
  assert.deepEqual(counts, { sockets: 0, health: 0, errors: 0 });
  const instance = one(lines.filter(l => l.startsWith('event=instance ')));
  for (const m of hellos) {
    assert.equal(instance, 'event=instance server_instance_id=' + m.server_instance_id);
    const conn = m.payload.connection_id;
    const stream = one(lines.filter(l => l.includes('event=stream early=false connection_id=' + conn)));
    const session = stream.split(' ')[0] + ' ';
    assert(lines.some(l => l.startsWith(session + 'event=accepted alpn=h3 ')));
    assert(lines.some(l => l.includes('event=room_enqueued connection_id=' + conn + ' ')));
    assert(lines.some(l => l.startsWith(session + 'event=udp ') && / rx=[1-9]\d* tx=[1-9]\d* /.test(l)));
  }
  return { id, result: data.result, detail: data.detail, connection: {
    transport: 'webtransport_quic', sockets: counts.sockets, udpObserved: true, sameInstance: true,
  } };
}

const close = await serveStatic();
try {
  await withFirefox(async browser => {
    for (const id of ['04', '07']) {
      try {
        const report = await run(browser, id);
        console.log(JSON.stringify(report));
      } catch (e) {
        const line = /room-proof\.mjs:(\d+)/.exec(e.stack)?.[1];
        console.error(JSON.stringify({ id, step, error: e.name, line }));
        process.exitCode = 1;
      }
    }
  }, { trust: true });
} finally { await close(); }
