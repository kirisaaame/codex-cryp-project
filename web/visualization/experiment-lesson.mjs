// UI only. The step descriptions never consume command bodies, messages or keys.
import { playbackState, subscribePlayback } from './playback.mjs';

const fields = {
  damage: ['伤害', '伤害由服务器按卡牌效果和目标状态计算。'],
  energy: ['能量', '剩余能量由服务器按本回合可用能量与卡牌费用计算。'],
  hp: ['生命值', '生命值由服务器按当前生命、护盾和卡牌效果结算。'],
};

function forged(field) {
  const [label, rule] = fields[field] ?? ['额外数值', '战斗结果由服务器结算。'];
  const extra = fields[field] ? field : '额外字段';
  return {
    title: '为什么拒绝这次出牌？',
    why: '出牌只需说明用哪张牌、选哪个目标。' + rule + (fields[field]
      ? '协议没有开放 ' + field + ' 字段，即使填 1 也会被拒绝。'
      : '出牌载荷里多了协议未允许的字段。'),
    chips: [['card_instance_id', '卡牌'], ['target', '目标'], [extra, label]],
    steps: [
      ['提交操作', '玩家选择卡牌和目标', '客户端提供操作意图，服务器根据房间里的真实手牌、回合和属性决定结果。', '允许提交  ·  卡牌实例 + 目标'],
      ['检查字段', '出牌载荷多了一个字段', '解析器逐个对照 PlayCard 的字段清单。前两项允许，' + extra + ' 没有对应项。', 'PlayCard.payload  ·  additionalProperties = false'],
      ['阻止请求', '在消息解析时拒绝', '解析器先检查字段名。无论这个数值是否合理，携带未声明的字段都会触发 UNKNOWN_FIELD。', '未声明的字段  →  UNKNOWN_FIELD'],
      ['保护状态', '这次请求没有进入结算', '权限、去重、战斗规则和状态提交都没有执行。移除多余字段后，合法操作仍需通过后续校验。', '本次出牌  ·  扣费 0  /  伤害 0  /  提交 0'],
    ],
  };
}

function cert(hostname) {
  return {
    title: hostname ? '为什么证书可信，连接仍会失败？' : '为什么不能信任这张证书？',
    why: hostname
      ? '证书链通过验证，但证书的 SAN 名单里没有目标主机 localhost。它不能证明当前服务器就是要访问的那一台。'
      : '探针无法从服务端证书建立到本地信任根的有效证书链，无法确认签发者的身份。',
    steps: [
      ['连接目标', '探针发起一次独立握手', '探针把 localhost 作为要验证的服务器名称。此实验连接独立于当前游戏通道。', '目标名称  ·  localhost'],
      ['验证证书', hostname ? '证书链通过，继续检查名称' : '证书链未能连到信任根', hostname ? '证书签发关系有效，还需确认它属于本次连接的目标。' : '仅凭证书自己声明的名称，客户端无法确认谁签发了它。', hostname ? '证书链  →  通过' : '证书链  →  无法建立信任'],
      ['判断身份', hostname ? 'SAN 中没有目标名称' : '无法确认服务器身份', hostname ? '浏览器或探针把目标名称和证书允许的名称逐项比对。目标不在名单里就要中止。' : '信任链已经不满足要求，不能据此声称后续的名称检查也失败了。', hostname ? 'localhost ∉ SAN' : '缺少可信的签发依据'],
      ['停止连接', '本次探针握手中止', '检查目标地址和正确的证书签发配置。验证失败时不会通过这条探针连接传输游戏指令。', '握手中止  ·  游戏通道独立'],
    ],
  };
}

const scenarios = {
  cert: cert(false),
  dedup: {
    title: '为什么重发没有再扣一次能量？',
    why: '同一玩家重发了相同编号、相同内容的请求。服务器查到上次的处理结果，直接返回原裁决和当前快照。',
    steps: [
      ['首次出牌', '保存这次出牌的裁决', '服务器把请求编号、内容比对信息和裁决关联保存，方便网络重试时查找。', '首次请求  →  保存结果'],
      ['原样重发', '同一个编号再次出现', '客户端沿用原请求编号。即使玩家点击了两次发送，业务上也可能是同一次操作。', '原请求编号  =  重发编号'],
      ['比对内容', '编号和内容都相同', '编号相同还要核对内容。同号改内容会触发请求冲突，不能复用原裁决。', '相同编号 + 相同内容  →  DUPLICATE_COMMAND'],
      ['返回原判', '这次无需重复结算', '玩家拿到已有裁决。服务端没有再次扣费、造成伤害或为这次重发增加状态版本。', '复用结果  ·  新增提交 0'],
    ],
  },
  forged: forged('damage'),
  transit: {
    title: '为什么改动后的消息不能交付？',
    why: '认证标签与受保护的数据绑定。记录被改动后，接收端计算的标签与原标签不一致，认证解密失败。',
    steps: [
      ['发送', '发送端生成认证标签', '发送密钥和本条消息的编号共同参与认证加密。', '受保护的记录 = 加密载荷 + 标签'],
      ['传输', '示意载荷发生变化', '只改变动画中的色块，保留原标签。', '载荷有变化  ·  原标签保留'],
      ['核验', '重新计算的标签不同', '接收端使用对应密钥检查整条记录，无法通过认证。', '收到的标签 ≠ 重新计算的标签'],
      ['拦截', '认证失败，不交付正文', '聊天会话停止。单凭认证失败无法判定实际故障是途中篡改还是其他原因。', 'AUTH_FAILED  ·  显示 0 条'],
    ],
  },
  hybrid: {
    title: '为什么要分握手和逐条加密？',
    why: '握手让双方得到同一会话的方向密钥。之后每条消息使用对称加密，避免每次发言都重做握手。',
    steps: [
      ['协商', 'Noise XX 交换握手消息', '双方在各自设备上计算共享秘密，私钥留在本地。', 'Noise XX  ·  X25519'],
      ['派生', '分开发送和接收密钥', '一方的发送密钥对应另一方的接收密钥。双方先独立核对握手指纹。', '握手完成  →  双向确认'],
      ['加密', '每条记录都有独立编号', 'AES-GCM 用方向密钥和本条记录的编号产生密文及认证标签。', 'AES-256-GCM  →  加密记录'],
      ['接收', '核验成功后交付', '中继转发加密记录。接收端认证解密并检查会话、方向和序号后才显示。', '本机写出 ≠ 对方已读'],
    ],
  },
  handshake: {
    title: '为什么握手要来回三次？',
    why: 'Noise XX 允许双方在没有预先保存对方公钥的情况下协商密钥，再由双方核对本次握手的指纹。',
    steps: [
      ['发起', '发起方发送临时公钥', '握手绑定当前房间、对局、双方座位和聊天代次，防止会话混用。', '发起方 → 应答方  ·  第 1 条'],
      ['回应', '应答方返回握手材料', '双方用临时密钥计算共享秘密。应答方的静态公钥在握手内受到保护。', '应答方 → 发起方  ·  第 2 条'],
      ['完成', '发起方补齐自己的握手材料', '发起方也发送受保护的静态公钥，双方完成剩余协商。', '发起方 → 应答方  ·  第 3 条'],
      ['核验', '握手完成后仍需核对', '密码库派生收发密钥。本次握手指纹一致并完成双向确认后，才开放聊天输入。', '已协商 ≠ 已核实队友'],
    ],
  },
  fingerprint: {
    title: '为什么一方确认还不能发送？',
    why: '双方需要分别核对同一次握手的指纹，并收到对方发来的加密确认。房间密码只控制入房。',
    steps: [
      ['计算', '两端各自生成握手摘要', '双方基于本次握手记录计算指纹，页面图解不展示实际值。', '握手记录  →  指纹'],
      ['核对', '经可信渠道比对完整指纹', '若不一致就停止聊天，不向对方发送正文。', '本地比对不通过  →  终止'],
      ['互认', '收到对端确认', '仅本机确认成功时，对方可能还没有核验，所以输入框仍保持锁定。', '本机已核对 + 已发确认 + 收到对方确认'],
      ['解锁', '双方确认完成后才允许发送', '切换聊天代次后，旧的确认不再适用于新会话。', '新会话  →  重新核验'],
    ],
  },
  order: {
    title: '为什么有的消息会被忽略，有的会让聊天停止？',
    why: '接收方只接受当前会话中下一个应到的序号。小于期望值表示已处理，大于期望值说明中间缺少记录。',
    steps: [
      ['会话', '先认会话代次和方向', '旧一轮的记录不能混进本轮聊天。', '旧代记录  →  STALE'],
      ['期望值', '假设下一条应该是第 4 条', '接收端按顺序推进游标，正常到达后只显示一次。', '期望 4，收到 4  →  继续'],
      ['重复', '收到已处理的第 3 条', '接收端忽略旧序号，不再次显示，仍然等待第 4 条。', '3 < 4  →  DUPLICATE'],
      ['断档', '若直接收到第 5 条', '缺少第 4 条，接收方不能跳过未处理的加密记录，本次聊天停止。', '5 > 4  →  GAP'],
    ],
  },
  expired: {
    title: '为什么标记解密成功却没有显示？',
    why: '战术标记只在发出它的对局和回合有效。认证通过只说明记录可验证，还要检查它是否仍适合现在的牌局。',
    steps: [
      ['标记', '记录对局和回合', '标记与发出时的战斗和回合一起加密，避免队友在新回合误用。', '示例  ·  第 2 回合'],
      ['认证', '先完成认证解密', '接收方要确认记录来自本轮聊天，内容和序号均符合要求。', '认证通过  →  进入时效检查'],
      ['时效', '到达时已经进入下一回合', '即使还是同一场战斗，只要回合变了，标记就不再适用。', '第 2 回合 ≠ 第 3 回合'],
      ['忽略', '不显示过期标记', '按正常顺序消费该记录，后续有效消息仍可接收。', 'EXPIRED  ·  展示 0 次'],
    ],
  },
  rate: {
    title: '为什么连续发送会被暂缓？',
    why: '发送端检查最近一秒的消息数量和等待中继的队列。任一达到上限都会暂停新发送，单凭 LIMIT 无法区分具体原因。',
    steps: [
      ['计数', '只统计用户发送的内容', '确认帧占用待处理位置，但不计入用户消息的频率额度。', '滑动窗口  ·  最近 1 秒'],
      ['频率', '一秒已有 5 条时再发一条', '第 6 条暂缓发送，等较早的记录离开时间窗口再试。', '最近一秒 ≥ 5 条  →  LIMIT'],
      ['队列', '还有另一条独立约束', '如果待处理记录已达 16 条，即使发送频率不高，也暂时不接收新消息。', '待处理 ≥ 16 条  →  LIMIT'],
      ['恢复', '保留未发送的草稿', '这次没有写出新消息。等待额度恢复后由玩家再次发送。', '不自动重发  ·  不额外占用序号'],
    ],
  },
};

if (!document.querySelector('link[href$="/experiment-lesson.css"]')) {
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = '/experiment-lesson.css';
  document.head.append(style);
}
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const speed = document.querySelector('#animation-speed');
const pad = n => String(n).padStart(2, '0');

// All markup below is fixed. Values read from the page are never parsed as HTML.
function player(id) {
  const box = document.createElement('section');
  box.className = 'lab-lesson';
  box.id = id;
  box.hidden = true;
  box.setAttribute('aria-label', '实验判定过程');
  box.innerHTML = `
    <div class="lab-line"><span class="lab-origin"></span><code></code></div>
    <h4></h4><p class="lab-why"></p>
    <div class="lab-checks"></div>
    <div class="lab-route" aria-hidden="true"><i></i><i></i><i></i><i></i><span></span></div>
    <div class="lab-track" role="group" aria-label="查看判断步骤"></div>
    <div class="lab-card">
      <div class="lab-line"><b></b><div class="lab-controls">
        <button type="button" data-lab="prev" aria-label="实验上一步">‹</button>
        <button type="button" data-lab="toggle"></button>
        <button type="button" data-lab="next" aria-label="实验下一步">›</button>
        <button type="button" data-lab="speed" aria-label="实验动画速度"></button>
      </div></div>
      <p></p><div class="lab-formula"></div>
    </div>
    <div class="lab-impact"></div>`;
  const q = selector => box.querySelector(selector);
  const control = name => q('[data-lab="' + name + '"]');
  let model, timer, index = 0, playing = false, rate = Number(speed?.value) || 1;
  function playback(auto) {
    clearTimeout(timer);
    playing = auto && index < model.steps.length - 1 && !document.hidden;
    const ended = index === model.steps.length - 1;
    control('toggle').textContent = playing ? '暂停' : ended ? '重播' : '播放';
    control('toggle').setAttribute('aria-label', control('toggle').textContent + '实验动画');
    control('prev').disabled = index === 0;
    control('next').disabled = ended;
    control('speed').textContent = rate + '×';
    box.classList.toggle('lab-playing', playing);
    box.style.setProperty('--lab-time', (3800 / rate) + 'ms');
    if (playing) timer = setTimeout(() => seek(index + 1, true), 3800 / rate);
  }
  function seek(next, auto = false) {
    index = Math.max(0, Math.min(next, model.steps.length - 1));
    const [, title, detail, formula] = model.steps[index];
    box.dataset.step = String(index + 1);
    q('.lab-route').style.setProperty('--lab-index', index);
    q('.lab-route').querySelectorAll('i').forEach((point, n) => {
      point.textContent = n >= index ? pad(n + 1) : '✓';
      point.className = n === index ? 'selected' : n < index ? 'visited' : '';
      if (box.dataset.tone === 'blocked' && n === 2 && index >= 2) point.textContent = '×';
      if (box.dataset.tone === 'repeat' && n === 3 && index === 3) point.textContent = '↶';
    });
    [...q('.lab-track').children].forEach((button, n) => {
      button.setAttribute('aria-current', n === index ? 'step' : 'false');
      button.classList.toggle('lab-done', n < index);
    });
    q('.lab-card b').textContent = title;
    if (!motion.matches) {
      q('.lab-card').animate([{ opacity: .55, transform:'translateY(3px)' }, { opacity:1, transform:'none' }], {duration:220});
    }
    q('.lab-card p').textContent = detail;
    q('.lab-formula').textContent = formula;
    playback(auto);
  }
  function pause() { if (playing) playback(false); }
  function hide() { pause(); box.hidden = true; }
  function show(data, origin, code = '', impact = '', auto = true) {
    model = data;
    box.hidden = false;
    box.dataset.tone = code === 'DUPLICATE_COMMAND' ? 'repeat' : code ? 'blocked' : 'example';
    q('.lab-origin').textContent = origin;
    q('code').textContent = code;
    q('h4').textContent = data.title;
    q('.lab-why').textContent = data.why;
    q('.lab-impact').textContent = impact;
    const chips = q('.lab-checks');
    chips.replaceChildren();
    for (const [n, [key, name]] of (data.chips ?? []).entries()) {
      const tag = document.createElement('span');
      tag.textContent = (n === 2 ? '× ' : '✓ ') + name + ' · ' + key;
      chips.append(tag);
    }
    const track = q('.lab-track');
    track.replaceChildren();
    data.steps.forEach(([name], n) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = pad(n + 1) + ' ' + name;
      button.addEventListener('click', () => seek(n));
      track.append(button);
    });
    seek(0, auto && !motion.matches);
  }
  control('toggle').addEventListener('click', () => {
    if (index === model.steps.length - 1) seek(0, true);
    else playback(!playing);
  });
  control('prev').addEventListener('click', () => seek(index - 1));
  control('next').addEventListener('click', () => seek(index + 1));
  control('speed').addEventListener('click', () => {
    rate = rate === 4 ? 0.5 : rate * 2;
    playback(playing);
  });
  function syncSpeed() {
    rate = Number(speed?.value) || 1;
    if (!box.hidden) playback(playing);
  }
  function replayIfFinished() {
    if (!box.hidden && index === model.steps.length - 1 && !motion.matches) seek(0, true);
  }
  return { box, show, pause, hide, syncSpeed, replayIfFinished };
}

const game = player('experiment-lesson');
const guide = player('experiment-guide');
const chat = player('experiment-chat');
const nodes = document.querySelector('#flow-nodes');
const overlay = document.querySelector('#guide-overlay');
const guideOpen = () => overlay && !overlay.hidden;
const players = [game, guide, chat];
const pauseAll = () => players.forEach(p => p.pause());
speed?.addEventListener('change', () => players.forEach(p => p.syncSpeed()));
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseAll(); });
motion.addEventListener('change', () => { if (motion.matches) pauseAll(); });
subscribePlayback((type, state) => {
  if (state.paused || type === 'replay') pauseAll();
});

function counters() {
  const values = ['revision-label', 'energy-value', 'enemy-hp-label', 'hand-count'].map(id => {
    const match = document.getElementById(id)?.textContent.match(/\d+/);
    return match ? Number(match[0]) : null;
  });
  return values.every(Number.isSafeInteger) ? values : null;
}
function impact(before) {
  const after = counters();
  if (!before || !after) return '';
  return '本机操作前后  ·  ' + ['REV', '能量', '敌方生命', '手牌'].map((s, i) =>
    s + ' ' + before[i] + ' → ' + after[i]).join('   /   ');
}

// Remember the choice made at submit time, not the selector's later value.
let pending, current, lastShown, trace;
document.addEventListener('click', e => {
  const action = e.target.closest('button')?.id;
  if (action === 'run-forged' || action === 'run-duplicate') {
    const selected = document.querySelector('#forged-field')?.value;
    pending = {
      field: action === 'run-forged' && Object.hasOwn(fields, selected) ? selected : null,
      node: action === 'run-forged' ? 'decode' : 'dedup',
      before: counters(),
    };
  } else if (['start-scene', 'run-certificate', 'confirm-card', 'end-turn', 'confirm-leave', 'restart-battle'].includes(action)) {
    pending = null;
  }
}, true);

function evidence() {
  for (const button of nodes.querySelectorAll('[data-state="rejected"], [data-state="info"]')) {
    const node = button.dataset.node;
    const code = button.querySelector('.node-source')?.textContent.split(' · ').at(-1);
    if (node === 'decode' && code === 'UNKNOWN_FIELD') return { node, code, model: forged };
    if (node === 'dedup' && code === 'DUPLICATE_COMMAND') return { node, code, model: () => scenarios.dedup };
    if (node === 'certificate_verify') {
      if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return { node, code, model: () => cert(true) };
      if (['DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(code)) {
        return { node, code, model: () => cert(false) };
      }
    }
  }
}
function syncGame() {
  const id = document.querySelector('#trace-id')?.textContent;
  if (trace !== id) {
    trace = id;
    current = lastShown = null;
    game.hide();
  }
  const event = evidence();
  if (!event) {
    lastShown = null;
    game.hide();
    return;
  }
  const selected = nodes.querySelector('[aria-pressed="true"]')?.dataset.node;
  if (selected && ![event.node, 'receipt'].includes(selected)) {
    game.hide();
    return;
  }
  if (lastShown === event.code && !game.box.hidden) return;
  if (pending?.node === event.node) {
    current = { field: pending.field, impact: impact(pending.before) };
    pending = null;
  }
  lastShown = event.code;
  const source = event.node === 'certificate_verify' ? 'TLS 探针结果' : '服务端回执';
  game.show(event.model(current?.field), source + ' · 判断过程图解', event.code,
    current?.impact, !guideOpen() && !playbackState().paused);
  if (!guideOpen() && !playbackState().paused) {
    game.box.scrollIntoView({ block: 'nearest' });
  }
}
if (nodes) {
  document.querySelector('#node-observation')?.after(game.box);
  nodes.addEventListener('click', e => {
    const node = e.target.closest('[data-node]')?.dataset.node;
    if (node && node === evidence()?.node && !playbackState().paused && !guideOpen()) game.replayIfFinished();
  });
  new MutationObserver(syncGame).observe(nodes, {
    attributes: true, attributeFilter: ['data-state','aria-pressed'], childList: true, subtree: true,
  });
  syncGame();
}

// Keep D's original chapter cards and game controls. Every guide has its own
// example, independent of actual receipts and the shared transport replay.
if (overlay) {
  document.addEventListener('click', e => {
    const trigger = e.target.closest('[data-guide], #open-aes-guide');
    if (!trigger) return;
    const key = trigger.dataset.guide ?? 'hybrid';
    queueMicrotask(() => {
      if (!guideOpen() || !Object.hasOwn(scenarios, key)) return;
      const anchor = overlay.querySelector('.guide-journey');
      if (!anchor) return;
      pauseAll();
      anchor.after(guide.box);
      guide.show(scenarios[key], '实验步骤 · 教学示意');
    });
  });
  new MutationObserver(() => { if (!guideOpen()) guide.hide(); }).observe(overlay, { attributes: true, attributeFilter: ['hidden'] });
}

const blocks = { DUPLICATE:'order', GAP:'order', STALE:'order', EXPIRED:'expired', LIMIT:'rate', UNVERIFIED:'fingerprint' };
document.addEventListener('sgl-chat-trace', ({ detail }) => {
  const last = detail?.events?.findLast?.(item => item.node === 'block');
  const target = document.querySelector('#chat-focal-card');
  if (!target || !last || (detail.selected !== 'block' && !(detail.activity && detail.events.at(-1) === last))) {
    chat.hide();
    return;
  }
  const { result } = last;
  const example = result === 'AUTH_FAILED'
    ? detail.events.some(item => item.node === 'authenticate' && item.result === 'failed') ? 'transit' : 'fingerprint'
    : Object.hasOwn(blocks, result) ? blocks[result] : null;
  if (!example) { chat.hide(); return; }
  if (chat.box.hidden || chat.box.querySelector('code').textContent !== result) {
    target.after(chat.box);
    chat.show(scenarios[example], '客户端事件 · 规则示例', result,
      '示例帮助理解规则，具体原因以本机事件为准。', !guideOpen() && !playbackState().paused);
  }
});
