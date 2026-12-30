import './experiment-lesson.mjs';
import { playbackState } from './playback.mjs';
// Educational data only. No command payloads, transport hooks, or key material.
(() => {
  const tabs = document.querySelector('#lesson-topics');
  if (!tabs || document.querySelector('#link-lesson')) return;
  const demos = [
    {
      title: '我连到的真是房主吗？',
      intro: 'TLS 1.3 先核对服务器身份。这里展示证书认证的几个检查点。',
      steps: [
        ['信任链', '服务器证书', '逐级验证签名', '受信任的根', '浏览器检查证书有效期、签名和签发关系，确认这条链能连到本机信任的根证书。'],
        ['核对名称', '目标地址', '比对 SAN', '名称匹配', '再检查证书的 SAN 是否包含目标域名或 IP。即使证书由可信机构签发，地址不匹配也要停止。'],
        ['验签', '握手记录', '验证握手签名', '持有对应私钥', '服务器用私钥签署握手摘要等信息。客户端用证书里的公钥验签，确认对方确实持有对应私钥。'],
        ['确认握手', '握手记录', '核对 Finished', '允许传输', '双方用各自的握手密钥核对握手记录。验证通过后，才能按协商结果保护后续出牌。']
      ],
      strip: ['证书链', 'SAN', '握手签名', 'Finished'],
      caption: '服务器身份检查',
      note: '在建立连接时完成，无需每次出牌都重新验证证书。'
    },
    {
      title: '密钥没有传过去，双方怎么得到同样的秘密？',
      intro: 'X25519 让双方只交换临时公钥。私钥和算出的共享秘密始终留在本端。',
      steps: [
        ['各自生成', '玩家端', '各自生成密钥对', '房主端', '两端各有一把临时私钥和一把对应的公钥。私钥只在本机使用。'],
        ['交换公钥', '玩家公钥', '双向交换', '房主公钥', '网络上传递的是公钥。握手认证把这次交换与服务器身份绑定在一起。'],
        ['各自计算', '玩家私钥', '结合房主公钥', '本地共享秘密', '玩家用自己的私钥和房主的公钥计算。房主用自己的私钥和玩家的公钥做对应计算。'],
        ['交给 HKDF', '玩家端结果', '两侧相同', '房主端结果', '两边独立得到相同的共享秘密。接着交给密钥派生函数，由它生成不同用途的密钥。']
      ],
      strip: ['临时密钥对', '公钥交换', '本地计算', '共享秘密'],
      caption: '双方各自计算',
      note: 'X25519 负责协商共享秘密，身份验证由握手协议完成。'
    },
    {
      title: '同一场战斗，为什么需要多把密钥？',
      intro: 'HKDF 从共同的秘密出发，按握手阶段、收发方向和用途生成不同的密钥材料。',
      steps: [
        ['提取', '共享秘密', 'HKDF 提取', '握手秘密', '把共享秘密和前一阶段提供的盐值放进提取步骤，两端就有了同一份后续派生材料。'],
        ['绑定握手', '阶段秘密', '结合握手摘要', '流量秘密', '握手记录的摘要把派生结果与本次连接绑定。握手和应用数据分阶段使用不同的秘密。'],
        ['分方向', '玩家发送', '方向标签', '房主发送', '发送出牌和返回回执使用不同的方向标签。玩家的发送密钥与房主的接收密钥配对。'],
        ['分用途', '单向流量秘密', '以用途作标签', '密钥与初始向量', 'QUIC 按用途分别派生包保护密钥、初始向量 IV 和包头保护密钥。它们各做一件事。']
      ],
      strip: ['提取', '握手摘要', '收发方向', '用途标签'],
      caption: '密钥派生',
      note: '双方知道相同的标签和上下文，就能各自算出对应的密钥。'
    },
    {
      title: '这次出牌如何加密，又怎样安全地还原？',
      intro: 'AES-256-GCM 同时保护内容和完整性。接收方只有在认证标签通过校验后才交付消息。',
      steps: [
        ['生成密钥流', '方向密钥 + IV', '结合包号', '本包密钥流', 'QUIC 把初始向量 IV 和包号组合成本包的唯一编号（Nonce）。AES 用密钥加密一串计数器，生成和载荷配对的密钥流。'],
        ['加密', '出牌载荷', '逐位异或 ⊕', '加密载荷', '将载荷和密钥流逐位组合。遇到 1 就翻转这一位，遇到 0 就保持原样。再用同一段密钥流做一次，便能还原。'],
        ['生成标签', '包头 + 加密载荷', '计算认证标签', '附上 16 B 标签', 'GCM 把包头中的附加认证数据（AAD）、加密载荷和长度一起纳入校验，再与本包的 AES 掩码异或，得到认证标签。'],
        ['传输', '玩家端', '发送受保护的包', '房主端', '包头参与认证，QUIC 还会单独保护部分包头字段。下面只画与载荷加密和认证有关的部分。'],
        ['核验标签', '收到数据包', '重新计算标签', '标签一致', '接收方用约定的密钥、包号和收到的数据重新计算标签。核对通过，才允许把还原的内容交给游戏。'],
        ['解密交付', '加密载荷', '同一密钥流 ⊕', '交给游戏解析', '接收端按相同方法生成密钥流并还原载荷。通过认证后，游戏仍要检查出牌格式、回合和能量。']
      ],
      caption: 'QUIC 包保护示意',
      note: '仅演示协商到 AES-256-GCM 时的原理。色块不对应实际包长。'
    }
  ];
  const rejection = [
    ['途中变化', '玩家端', '载荷发生变化', '房主端', '途中有一处加密载荷发生变化，附带的标签仍是发送时的标签。这里只改变图中的色块。'],
    ['核验失败', '收到数据包', '重新计算标签', '标签不一致', '接收端根据收到的内容重新计算，得到的标签与随包到达的标签不一致。'],
    ['拒绝交付', '认证失败', '丢弃这个包', '游戏未收到', '这个包不会交给游戏解析。它与「数值伪造」不同，后者能通过链路认证，但会在解析游戏字段时被拒绝。']
  ];
  const chatModel = {
    title: '一条战术消息怎样安全送达？',
    intro: '从发送端到队友端，跟着一条 12 字节的示例消息走完七步。点击第 04 步可拆开 AES-GCM。',
    steps: [
      ['握手与核验', '双方临时公钥', 'Noise XX 握手', '收发方向密钥', '双方交换公钥，各自在本地计算共享秘密并派生方向密钥。再通过可信渠道核对本次握手指纹，双方确认后才允许发送。'],
      ['编码消息', '正文 12 B', '加入会话信息', '内层消息 84 B', '消息带上版本、会话代次、方向、序号和类型。示例中这些字段与 JSON 格式占 72 字节，正文占 12 字节。长度随内容和字段而变。'],
      ['生成编号', '发送方向计数器', '取本条唯一编号', 'Nonce · 12 B', 'Noise 用自己的发送计数器构造 Nonce，让同一把密钥下的每条记录使用不同的起点。双方各自维护计数器，包外的业务序号另作顺序检查。'],
      ['认证加密', '内层消息 84 B', 'AES-256-GCM', '密文 84 B + 标签 16 B', 'AES 把计数值变成密钥流，与消息逐位异或得到密文。GCM 再为密文生成认证标签，接收端凭它检查记录有没有被改动。'],
      ['封装记录', '加密记录 100 B', 'Base64 编码', 'data 字段 136 字符', '密文与标签合起来是 100 字节，编码为 136 个字符再放入外层记录。Base64 只改变表示方法。外层字段和网络开销另计。'],
      ['中继转发', '发送方已写出', '房间服务转发', '等待接收端验证', '房间服务能看见方向、代次、序号和长度等信息。它按成员关系转发加密记录，手里没有双方的聊天密钥。本机写出也无法证明队友已收到。'],
      ['认证解密', '密文 + 认证标签', '验证并还原', '交给聊天窗口', '接收方一次调用完成认证解密。标签正确后，再核对内外层的方向、代次和序号。内容合法且未过期才显示一次。']
    ],
    note: '教学样例 · 只显示计算步骤和长度，不读取正文、密文或密钥。'
  };
  demos.push(chatModel);
  const chatFailure = [
    ['途中改动', '原记录 100 B', '一个色块被改动', '仍附原标签', '改变的是画面中的示意色块。接收方将根据到达的记录核对原标签。'],
    ['认证失败', '收到的加密记录', '认证标签不匹配', '拒收 · 不显示', '认证解密失败，密码库不返回可供界面使用的正文。本次聊天停止，牌局可以继续。']
  ];
  const sub = [
    ['密钥流', '发送密钥 + Nonce', 'AES 加密计数块', '本条密钥流', 'AES 每次处理 16 字节。对不同的计数块分别加密，再按顺序拼起来。84 字节需要六块，最后一块只用前四个字节。',
     'Sᵢ = AES(K, counterᵢ)    ·    84 B = 5 × 16 B + 4 B'],
    ['异或', '消息比特', '与密钥流异或 ⊕', '密文 · 等长', '把对应的两位放在一起，相同得 0，不同得 1。再与相同的密钥流异或一次，便能还原。图中使用四个虚构的示意位。',
     'C = P ⊕ S    ·    P = C ⊕ S'],
    ['算标签', '密文和长度', 'GHASH 汇总', '认证标签 16 B', 'GHASH 从全零开始，每读一块密文，就先跟上一步的结果异或，再按固定规则乘上认证子密钥 H。算完长度块后，与这条记录的 AES 掩码异或，得到标签 T。',
     'T = AES(K, J₀) ⊕ GHASH(H, 密文和长度块)'],
    ['验标签', '收到的密文和标签', '核对本地计算值', '通过后才交付', '接收端用同方向的密钥与同步编号进行认证解密。标签不一致就拒绝整条记录，界面不会拿到任何正文。',
     'Open(K, N, C ∥ T) → P 或认证失败']
  ];
  const formulas = [
    ['VerifyChain(证书链, 信任根)', 'Match(目标域名或 IP, SAN)', 'Verify(证书公钥, 握手签名, 签名输入)', 'Finished = HMAC(确认密钥, 握手记录摘要)'],
    ['A = X25519(a, 基点)    ·    B = X25519(b, 基点)', '玩家发送 A    ⇄    房主发送 B', 'X25519(a, B) = X25519(b, A)', '共享秘密 → HKDF 密钥派生'],
    ['握手秘密 = HKDF-Extract(派生盐, 共享秘密)', '流量秘密 = Derive-Secret(阶段秘密, 标签, 握手记录)', '客户端发送密钥 = 服务端接收密钥', 'HKDF-Expand-Label(流量秘密, 用途标签, 上下文, 长度)'],
    ['Nonce = IV ⊕ 补齐的包号    ·    Sᵢ = AES(K, counterᵢ)', 'C = P ⊕ S    ·    逐位异或', 'T = AES(K, J₀) ⊕ GHASH(H, AAD, C, 长度)', '受保护的载荷 = C ∥ T', 'Compare(收到的标签, 本地重算的标签)', 'P = C ⊕ S    ·    认证通过才交付'],
    ['Noise_XX_25519_AESGCM_SHA256  →  发送密钥 / 接收密钥', 'UTF8(JSON(内层消息)) → 72 B + 12 B = 84 B', 'Nonce = 4 个零字节 ∥ 8 字节大端计数值', '(C, T) = AES-GCM.Seal(K, Nonce, P)  ·  84 B + 16 B', 'Base64(C ∥ T) → 4 × ⌈100 / 3⌉ = 136 字符', '发送端写出 → 服务端中继 → 接收端读取', 'Open(K, Nonce, C ∥ T) → 校验内外层 → 交付']
  ];
  const names = [
    ['信任链', 'SAN', '验签', '确认'],
    ['生成', '交换', '计算', '派生'],
    ['提取', '绑定', '方向', '用途'],
    ['密钥流','异或','标签','传输','核验','解密'],
    ['协商','编码','编号','AEAD 加密','封装','中继','验收']
  ];
  function lessonDetails() {
    const detail = topic===4 && i===3;
    panel.hidden = !(detail && subIndex===0 || isAES() && i===0);
    if (panel.hidden) panel.open=false;
    const active = detail && subIndex>=0;
    q('.ld-sub').hidden = !detail;
    [...q('.ld-sub').children].forEach((b,j)=>b.setAttribute('aria-pressed',String(j===subIndex+1)));
    let formula = active ? sub[subIndex][5] : formulas[topic][i];
    if(outgoing()) formula = topic===4
      ? i===5 ? '加密记录改变，原标签保留' : 'Open(K, Nonce, 改动后的记录) → 认证失败'
      : ['改动后的载荷 ∥ 原标签','本地重算的标签 ≠ 收到的标签','认证失败 → 丢弃该包'][i-3];
    q('code').textContent=formula;
    q('.ld-alg').textContent=topic===4 ? (detail?'AES-256-GCM':'Noise XX') : buttons[topic].textContent;
    [...q('.ld-nav').children].forEach((b,j)=>{b.setAttribute('aria-current',i===j?'step':'false');b.dataset.done=String(j<i);});
    const role = topic===4 ? ['会话建立','发送端 · Worker','发送端 · Noise','发送端 · Worker','发送端 · 记录层','房间服务','接收端 · Worker'][i] : '连接原理';
    q('.ld-source').textContent='教学示意  /  '+(active && subIndex===3?'接收端 · Worker':role);
  }
  function chatStrip() {
    if (i===3 && subIndex===1) return '<div class="ld-bits"><b>示意位</b><span>1 0 1 1</span> ⊕ <span>0 1 1 0</span> = <strong>1 1 0 1</strong></div>';
    const labels = [
      ['临时公钥','共享秘密','收发密钥','双向核验'],
      ['版本和代次','方向与序号','消息类型','正文长度'],
      ['方向独立','计数递增','构造 Nonce','交给 AES']
    ];
    if(i<3) return '<div class="ld-strip">'+labels[i].map((s,n)=>'<span class="'+(n===3?'current':'past')+'">'+s+'</span>').join('')+'</div>';
    if(i===3 && subIndex===0)return '<div class="ld-lanes">'+['16 B','16 B','16 B','16 B','16 B','4 B'].map(s=>'<span>'+s+'</span>').join('')+'</div>';
    return '<div class="ld-record"><span>'+(outgoing()?'密文已变化':'密文')+' · 84 B</span><span>标签 · 16 B</span></div>';
  }
  let subIndex = -1;
  const view = document.createElement('section');
  view.id = 'link-lesson';
  view.setAttribute('aria-label', '链路原理分步图解');
  const q = selector => view.querySelector(selector);
  const buttons = [...tabs.querySelectorAll('button')];
  const note = document.querySelector('#node-explanation');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const symbol = {
    play: 'M6 4l12 8-12 8Z', pause:'M8 5v14M16 5v14', back:'M15 5l-7 7 7 7',
    forward:'M9 5l7 7-7 7', repeat:'M4 10a8 8 0 1 1 2 8M4 4v6h6',
    next:'M3 12h17m-5-5 5 5-5 5', exchange:'M3 8h17l-4-4M21 16H4l4 4',
    clock:'M12 4a8 8 0 1 0 .01 0M12 8v4l3 2', ok:'m4 12 5 5L20 6',
    fail:'M6 6l12 12M18 6 6 18', lock:'M5 10h14v11H5ZM8 10V7a4 4 0 1 1 8 0v3M12 14v3'
  };
  const svg = name => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + symbol[name] + '"/></svg>';
  const control = (id,label,icon) => '<button type="button" data-cmd="'+id+'" aria-label="'+label+'" title="'+label+'">'+svg(icon)+'</button>';
  view.innerHTML = `
    <div class="ld-head"><strong></strong><div class="ld-modes" role="group" aria-label="教学分支">
      <button type="button" data-cmd="normal">正常传输</button>
      <button type="button" data-cmd="changed">途中篡改</button>
    </div></div>
    <div class="ld-top"><div class="ld-stage"><span class="ld-count"></span><b></b><span class="ld-alg"></span></div>
      <div class="ld-keys">
        ${control('prev','上一步','back')}${control('toggle','播放图解','play')}${control('next','下一步','forward')}
        <button type="button" data-cmd="speed" aria-label="图解播放速度">1×</button>
      </div>
    </div>
    <div class="ld-nav" role="group" aria-label="算法各步"></div><div class="ld-meter" aria-hidden="true"></div>
    <div class="ld-sub" role="group" aria-label="拆开认证加密"></div><div class="ld-visual"></div><code></code>
    <div class="ld-copy" aria-live="polite" aria-atomic="true"></div>
    <div class="ld-source"></div><div class="ld-footer"></div>`;
  note.after(view);
  q('.ld-sub').innerHTML=['总览',...sub.map(s=>s[0])].map((s,n)=>'<button type="button" data-sub="'+(n-1)+'">'+s+'</button>').join('');
  // Illustrate byte positions with synthetic colours. No account or session data.
  const roundSteps = [
    ['字节替换','SubBytes','每个格子代表一个字节。AES 在一张固定的替换表里查出新值，逐格替换，位置不变。'],
    ['行移位','ShiftRows','从上到下分别循环左移 0、1、2、3 格。移出左边的格子从右边回来。'],
    ['列混合','MixColumns','每列的四个字节按固定规则组合。改变其中一个输入，就会影响这一列的多个输出。'],
    ['加轮密钥','AddRoundKey','当前的 16 个字节与这一轮的密钥逐位异或。轮密钥由 256 位密钥按固定规则展开。']
  ];
  const panel=document.createElement('details');
  panel.className='ld-round';
  panel.innerHTML=`<summary>拆开一个 AES 计数块 · 14 轮如何运作</summary>
    <div class="ld-round-note">每个色块代表一个字节。先加一次轮密钥，第 1–13 轮执行下方四步，第 14 轮跳过列混合。每块输出 16 字节密钥流。</div>
    <div class="ld-actions">${roundSteps.map(([name],n)=>'<button type="button" data-r="'+n+'">'+(n+1)+' '+name+'</button>').join('')}</div>
    <div class="ld-round-panel"><div class="ld-mats" aria-hidden="true"><div class="ld-mat"></div>${svg('next')}<div class="ld-mat"></div></div>
    <div><b></b><div class="ld-help"></div></div></div>`;
  q('code').after(panel);
  const grid = Array.from({length:16},(_,k)=>k);
  const shifted = grid.map(k=> 4*Math.floor(k/4)+(k%4+Math.floor(k/4))%4);
  const colors = [grid,grid.map(k=>(k*5+3)%16),shifted.map(k=>(k*5+3)%16),
    grid.map(k=>(k%4)*4+Math.floor(k/4)),grid.map(k=>(k*7+11)%16)];
  function round(n) {
    const [label,en,help]=roundSteps[n];
    panel.querySelectorAll('button').forEach((b,j)=>b.setAttribute('aria-pressed',String(j===n)));
    panel.querySelector('b').textContent=label+' · '+en;
    panel.querySelector('.ld-help').textContent=help;
    panel.querySelectorAll('.ld-mat').forEach((m,j)=>{
      m.innerHTML=colors[n+j].map((c,k)=>'<i style="--hue:'+((c*23+144)%360)+';--delay:'+((n===2?k%4:Math.floor(k/4))*115)+'ms"></i>').join('');
    });
  }
  panel.addEventListener('click',e=>{
    const b=e.target.closest('[data-r]');
    if(b)round(Number(b.dataset.r));
  });
  panel.addEventListener('toggle',()=>{if(panel.open)pause();});
  round(0);
  let chatMode = false;
  let topic = -1, i = 0, changed = false, playing = false, timer;
  let speed = Number(document.querySelector('#animation-speed')?.value) || 1;
  const rows = () => demos[topic].steps;
  const isAES = () => topic === 3;
  const pad = n => String(n).padStart(2,'0');
  const cmd = id => q('[data-cmd="' + id + '"]');
  const outgoing = () => changed && ((isAES() && i>=3) || (topic===4 && i>=5));
  function controls() {
    const last = i === rows().length - 1;
    cmd('prev').disabled = i === 0;
    cmd('next').disabled = last;
    const title = playing ? '暂停图解' : last ? '重播图解' : '播放图解';
    const play = cmd('toggle');
    play.setAttribute('aria-label',title);
    play.title = title;
    play.innerHTML = svg(playing ? 'pause' : last ? 'repeat' : 'play');
    cmd('speed').textContent = speed + '×';
    view.dataset.playing = String(playing);
    view.style.setProperty('--beat', (4600/speed)+'ms');
    view.style.setProperty('--hop', (1000/speed)+'ms');
    clearTimeout(timer);
    if (playing) timer = setTimeout(() => {
      if(topic===4 && i===3 && subIndex<3) go(i,true,subIndex+1);
      else go(i + 1, true);
    },5200/speed);
  }
  function diagram(step) {
    const bad = outgoing(), last = i === rows().length - 1;
    const from = ['输入','操作','输出'];
    const tags = topic === 1 && i <= 1 ? ['玩家端','操作','房主端'] : i === 3 && isAES() ? ['发送方','传输中','接收方'] : from;
    let board = '<div class="ld-chain">';
    for (let n=0;n<3;n++) {
      const sign = n === 2 && last ? svg(bad?'fail':'ok') : '';
      board += '<div class="ld-box"><small>'+tags[n]+'</small><b>'+sign+step[n+1]+'</b></div>';
      if (n<2) board += '<div class="ld-path">'+svg(topic===1&&i===1?'exchange':'next')+'<i></i></div>';
    }
    board += '</div>';
    if (topic===4) return board + chatStrip();
    if (!isAES()) {
      const strip = demos[topic].strip.map((name,j) =>
        '<span class="'+(i===j?'current':i>j?'past':'')+'">'+(i>j?'✓ ':'')+name+'</span>').join('');
      return board + '<div class="ld-caption">'+demos[topic].caption+'<span>教学示意</span></div><div class="ld-strip">'+strip+'</div>';
    }
    const verdict = i<2 ? i===0?'准备数据':'已加密 · 待计算标签' : i===2 ? '标签已生成' : i===3 ? bad?'载荷有变化':'传输中' :
      i===4 ? bad?'标签不一致':'标签一致' : bad?'已丢弃 · 未交付':'已认证 · 可交付';
    const payload = i===0?'出牌载荷':bad?'加密载荷 · 已改动':'加密载荷';
    const tag = i<2?'待生成':(bad&&i>=4?'不匹配':'标签 16 B');
    const lanes = '<div class="ld-packet"><span>包头 AAD</span><span>'+payload+'</span><span>'+tag+'</span></div>';
    const phase = i<=1 ? '发送端 · 加密' : i===2?'发送端 · 认证':i===3?'传输途中':'接收端 · 校验';
    return board + '<div class="ld-caption">'+phase+'<span>'+verdict+'</span></div>'+lanes;
  }
  function go(index, auto=false, inner=-1) {
    if (view.hidden || topic < 0) return;
    i = Math.max(0,Math.min(index,rows().length-1));
    playing = auto && i < rows().length-1;
    subIndex = topic===4 && i===3 ? inner : -1;
    const step = subIndex>=0 ? sub[subIndex] : outgoing() ? topic===4 ? chatFailure[i-5] : rejection[i-3] : rows()[i];
    lessonDetails();
    view.dataset.bad = String(outgoing());
    view.dataset.phase = String(i);
    view.dataset.aes = String(isAES());
    q('.ld-count').textContent = pad(i+1)+' / '+pad(rows().length);
    q('.ld-stage b').textContent = step[0];
    q('.ld-visual').innerHTML = diagram(step);
    q('.ld-copy').textContent = step[4];
    q('.ld-footer').textContent = demos[topic].note;
    [...q('.ld-meter').children].forEach((b,j)=>{
      b.setAttribute('aria-current',i===j?'step':'false');
      b.dataset.done = String(j<i);
    });
    controls();
  }
  function build() {
    const model = demos[topic];
    q('.ld-head strong').textContent = model.title;
    q('.ld-modes').hidden = !isAES() && topic!==4;
    q('.ld-nav').innerHTML=names[topic].map((name,j)=>'<button type="button" data-step="'+j+'"><small>'+pad(j+1)+'</small>'+((changed && topic===4 && j===6)?'拒收':name)+'</button>').join('');
    cmd('normal').setAttribute('aria-pressed',String(!changed));
    cmd('changed').setAttribute('aria-pressed',String(changed));
    q('.ld-meter').innerHTML = rows().map(([label],index)=>{
      if(changed && isAES() && index>=3) label = rejection[index-3][0];
      if(changed && topic===4 && index>=5) label=chatFailure[index-5][0];
      return '<button type="button" tabindex="-1" data-progress="'+index+'" aria-label="第'+(index+1)+'步，'+label+'" title="'+label+'"><i></i></button>';
    }).join('');
  }
  function sync() {
    if(chatMode)return;
    const index = buttons.findIndex(b=>b.getAttribute('aria-pressed')==='true');
    if (tabs.hidden || !demos[index]) {
      view.hidden = true;
      playing = false;
      clearTimeout(timer);
      topic = -1;
      return;
    }
    if (index===topic && !view.hidden) return;
    topic = index;
    view.hidden = false;
    changed = false;
    build();
    go(index===4?3:0,index!==4 && !motion.matches && !document.hidden);
  }
  new MutationObserver(sync).observe(tabs,{attributes:true,subtree:true,attributeFilter:['hidden','aria-pressed']});
  view.addEventListener('click',e=>{
    const target = e.target.closest('button');
    if (!target || target.disabled) return;
    if(target.hasAttribute('data-sub')) return go(3,false,Number(target.dataset.sub));
    if(target.hasAttribute('data-progress'))return go(Number(target.dataset.progress));
    if (target.hasAttribute('data-step')) return go(Number(target.dataset.step));
    switch(target.dataset.cmd) {
      case 'prev': return subIndex>=0?go(3,false,subIndex-1):go(i-1);
      case 'next': return topic===4 && i===3 && subIndex<3?go(3,false,subIndex+1):go(i+1);
      case 'toggle':
        if (i===rows().length-1) return go(0,true);
        playing = !playing; return controls();
      case 'speed':
        speed = speed===0.5?1:speed===1?2:speed===2?4:0.5; return controls();
      case 'normal':
      case 'changed': {
        const mode = target.dataset.cmd==='changed';
        if(mode===changed)return;
        changed=mode;
        build();
        return go(topic===4?5:3,!motion.matches);
      }
    }
  });
  const pause=()=>{if(!view.hidden&&playing){playing=false;controls();}};
  document.addEventListener('visibilitychange',()=>{if(document.hidden)pause();});
  motion.addEventListener('change',()=>{if(motion.matches)pause();});
  document.querySelector('#pause-animation')?.addEventListener('click',pause);
  document.querySelector('#animation-speed')?.addEventListener('change',e=>{
    speed=Number(e.target.value)||1;
    if(!view.hidden)controls();
  });
  document.querySelector('#replay-animation')?.addEventListener('click',()=>go(0,!motion.matches));
  {
    const focal = document.querySelector('#chat-focal-card') ?? document.querySelector('.chat-trace-explanation');
    const toPlay = () => {
      if(!chatMode) return;
      chatMode=false;
      pause();
      note.after(view);
      topic=-1;
      sync();
    };
    function toChat(stage, auto=false, mismatch=false) {
      if (!focal) return;
      chatMode=true;
      topic=4;
      changed=mismatch;
      view.hidden=false;
      focal.after(view);
      build();
      go(stage, auto && !motion.matches && !document.hidden);
    }
    const showDetail = () => {
      if(!view.hidden) view.scrollIntoView({ block:'nearest' });
    };
    document.querySelector('#flow-nodes')?.addEventListener('click',()=>{toPlay();showDetail()});
    tabs.addEventListener('click',()=>{toPlay();showDetail()});
    document.querySelector('[data-flow-tab="chat"]')?.addEventListener('click',()=>{if(!chatMode)toChat(3);});
    document.querySelectorAll('[data-chat-sample]').forEach(button=>button.addEventListener('click',()=>{
      const id=button.dataset.chatSample;
      toChat(id==='send'?3:6,false,id==='mismatch');
      showDetail();
    }));
    document.querySelector('#open-aes-guide')?.addEventListener('click',pause);
    if (focal) toChat(3);
    document.querySelector('[data-flow-tab="play"]')?.addEventListener('click',toPlay);
    document.querySelector('#chat-trace-nodes')?.addEventListener('click',e=>{
      const step=({handshake:0,derive:0,verify:0,encrypt:3,relay:5,authenticate:6,deliver:6})[e.target.closest('[data-chat-node]')?.dataset.chatNode];
      if(step!==undefined){toChat(step);showDetail();}
      else toPlay();
    });
    document.addEventListener('sgl-chat-trace',e=>{
      if(!e.detail?.activity)return;
      const last=e.detail.events?.at(-1);
      if (last?.node === 'encrypt' && last.result === 'written' && !playbackState().paused && !document.body.classList.contains('guide-open')) toChat(3, true);
    });
  }
  sync();
})();
