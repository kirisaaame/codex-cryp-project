import { $, esc, icon } from '/ui.mjs';

// Page-level teaching layer for the right-hand "通信与校验" panel. It never
// sends chat messages, touches the game protocol, or displays payloads, keys,
// fingerprints or raw frames. All diagrams are labelled as teaching samples.
const NODE_VIEW = {
  select: {
    step: '01', title: '信道选择', flow: ['游戏裁决', '服务器必须读懂', '双人同步'], flowLabels: ['规则命令', '权威裁决'], principles: [
      ['谁能读懂', '游戏命令进入权威房间，由服务器校验规则并结算。', '服务器必须看到操作内容。'],
      ['端到端通道', '战术消息先由两端加密，中继只按成员关系转发。', '服务器不需要也不能读懂正文。'],
      ['先选边界', '先确定这条消息属于哪条通道，再进入对应节点。', '没有依据时不推断另一端已收到。'],
    ],
  },
  handshake: {
    step: '02', title: '握手协商', flow: ['你 · 发起方', '房间服务', '队友 · 应答方'], flowLabels: ['发出握手消息', '只转发握手'], principles: [
      ['交换临时公钥', '双方在 Noise XX 握手中交换临时公钥，私钥留在各自设备。', '握手只承载建连信息，不夹带聊天正文。'],
      ['各自计算秘密', '双方用本端私钥和对方公钥独立算出同一个共享秘密。', '算法：Noise XX / X25519。'],
      ['派生方向密钥', '握手完成后分别生成两个方向的会话密钥。', '每次新会话重新协商，旧记录不可复用。'],
    ],
  },
  derive: {
    step: '03', title: '会话密钥派生', flow: ['共享秘密', '双向密钥', '逐条加密'], flowLabels: ['本地计算', '得到会话密钥'], principles: [
      ['同一秘密', '握手完成时，两端得到相同的共享秘密。', '密钥值永远不写入页面、日志或导出。'],
      ['方向分离', '发起方→应答方与应答方→发起方各用独立密钥。', '一个方向出问题不会复用另一个方向的密钥。'],
      ['序号与 Nonce', '每条记录有连续序号，同一把密钥下 Nonce 不重复。', '后续消息按本次会话的密钥保护。'],
    ],
  },
  verify: {
    step: '04', title: '队友身份核验', flow: ['完整指纹', '当面或可信渠道比对', '加密确认'], flowLabels: ['可信渠道比对', '各自加密确认'], principles: [
      ['核对本次指纹', '完整指纹来自本次握手记录，双方通过可信渠道比对。', '右栏只展示核验状态，完整指纹放在专门核验界面。'],
      ['各自加密确认', '核对一致后各自发送一条加密确认记录。', '确认帧不计入聊天消息。'],
      ['核验后解锁', '双方都确认后才能发送；不符、超时或取消就停止本次聊天。', '游戏仍可继续，不会回退明文。'],
    ],
  },
  encrypt: {
    step: '05', title: '混合加密原理', flow: ['你 · 发送端', '房间服务', '队友 · 接收端'], flowLabels: ['本机加密', '只转发密文'], principles: [
      ['先商量好密钥', 'Noise XX · 每次建链', '用对方的公钥和自己的私钥，双方各自算出相同的秘密，再生成收发密钥。双方核对指纹后，每条消息都能沿用这次协商的结果。'],
      ['再逐条加密', 'AES-GCM · 每条消息', 'AES 用发送密钥和不同的计数值生成密钥流，与正文逐位异或，相同写 0，不同写 1。GCM 再算出认证标签，供队友检查改动。'],
      ['收件时核验', '队友端 · 收到后', '队友先检查外层序号，再用接收密钥解密并核对标签。标签不符就拒收。通过后还要核对内外信息，才能显示正文。'],
    ],
  },
  relay: {
    step: '06', title: '密文转发', flow: ['本机写出', '中继排队', '中继写出'], flowLabels: ['排队回执', '写出回执'], principles: [
      ['只认服务端证据', 'queued 只表示中继已排队，written 只表示中继已写出。', '两者都不能作为队友已读的依据。'],
      ['服务器看不到什么', '服务器看到外层长度、类型、会话代次、方向和序号。', '正文在密文里，中继没有聊天密钥。'],
      ['不推断已交付', '没有接收端记录时，右栏保持未观测。', '发送端不能推断对方已经收到或已经阅读。'],
    ],
  },
  authenticate: {
    step: '07', title: '完整性验证', flow: ['外层序号', '认证解密', '通过才交付'], flowLabels: ['检查序号', '认证解密'], principles: [
      ['先查外层顺序', '接收端检查会话代次、方向和连续序号。', '重复记录忽略，缺号则停止本次聊天。'],
      ['同一次库调用', '用接收密钥和 Nonce 一起完成解密与标签核验。', '验证前不能读取返回内容。'],
      ['失败就拦截', '标签不符或内外不一致时拒收记录。', '聊天窗不显示正文，游戏仍可继续。'],
    ],
  },
  deliver: {
    step: '08', title: '消息解密与交付', flow: ['认证通过', '内容检查', '聊天窗显示'], flowLabels: ['验证通过', '才显示消息'], principles: [
      ['验证通过才交付', '认证解密成功后，还要通过内容和时效检查。', '验证失败时右栏只显示失败，不展示正文。'],
      ['右栏只标状态', '右栏不显示聊天原文、密文或完整帧。', '只展示节点、方向、序号和结果。'],
      ['发送与接收分开', '发送端只确认本机写出，接收端才报告已交付。', '没有对方证据时不合并两边状态。'],
    ],
  },
  block: {
    step: '09', title: '异常拦截', flow: ['身份不符 / 超时', '认证失败 / 缺号', '拒绝并停聊'], flowLabels: ['触发原因', '拒绝并停聊'], principles: [
      ['按实际原因标注', '异常拦截只写实际收到的拒绝原因。', '例如认证失败、超时、缺号或超限。'],
      ['后续节点不执行', '被拦截后的解密、交付节点保持未发生。', '不补造未观测事件，不显示消息正文。'],
      ['会话清理', '失败或结束后清空当前聊天内容、草稿和密钥引用。', '已清除的路径标注为记录已清除。'],
    ],
  },
};

const SAMPLE_VIEW = {
  send: NODE_VIEW.encrypt,
  peer: {
    step: '08', title: '队友接收与交付', flow: ['服务器转发', '接收端核验', '验证后显示'], flowLabels: ['可信中继', '外层序号检查'], principles: [
      ['收到外层记录', '接收端先看会话代次、方向和序号，再取对应方向的密钥。', '服务器转发与接收端核验是两份独立证据。'],
      ['认证解密', '用接收密钥和 Nonce 完成解密与标签核验。', '只有核验通过，解密结果才交给聊天程序。'],
      ['实际显示才交付', '内容和时效检查通过后，聊天窗显示这条消息。', '发送端不能据此自动推断对方已读。'],
    ],
  },
  mismatch: {
    step: '09', title: '标签不符：拒绝交付', flow: ['接收端核验', '认证失败', '拒绝并停聊'], flowLabels: ['认证标签不符', '拒绝交付'], principles: [
      ['认证标签不匹配', '改写后的密文与原认证标签对不上，接收端拒绝这条记录。', '失败时聊天窗不显示正文。'],
      ['异常拦截', '右栏只显示实际原因“认证失败”，不补造后续节点。', '未执行的解密、交付节点保持未发生。'],
      ['保留边界', '关闭或失败后清理会话内容，不恢复原始记录用于演示。', '已清除的步骤标为记录已清除，而不是未发生。'],
    ],
  },
};

const chapters = {
  hybrid: {
    title: '看懂 <em>AES-GCM</em>',
    lead: 'AES 负责加密。GCM 规定如何用它隐藏消息内容，同时让收件人检查消息是否被改动。',
    journey: ['你', '使用已协商的密钥', '房间服务', '转发加密记录，没有聊天密钥', '队友', '收到后才能验证'],
    items: [
      {
        n: '01', title: '生成密钥流', tag: '发送端',
        text: '握手时，双方已经为这个方向生成了<b>会话密钥</b>。每条消息用一个数（Nonce）确定计数器的起点。同一把密钥下，这个数不能重复。',
        board: ['repeat', '计数器', '每处理一块就加 1', 'key', 'AES 加密计数值', '用密钥处理每个块', 'layers', '密钥流', '看似随机的 0 和 1'],
        boardTitle: '',
        caption: '长消息会分成多块。把 AES 为每块生成的结果按顺序接起来，就得到了密钥流。',
      },
      {
        n: '02', title: '逐位异或，生成密文', tag: '保密性',
        text: '计算机会把消息表示成许多 0 和 1，每个数字叫一<b>位</b>。把消息的每一位与密钥流对应的位做异或（⊕），<b>相同得 0，不同得 1</b>。',
        board: 'xor',
        caption: '这两组单比特示例彼此独立。实际处理时，所有结果按原顺序组成密文。',
      },
      {
        n: '03', title: '生成认证标签', tag: '完整性',
        text: '密文隐藏内容，<b>认证标签</b>让队友检查消息是否被改动。GCM 用密钥处理密文和附加数据（若有），再结合本条消息的 Nonce 算出标签。',
        board: ['lock', '密文', '及可选的附加数据', 'shield', 'GCM 生成标签', '结合密钥与 Nonce', 'check', '认证标签', '随密文一起发送'],
        boardTitle: 'gold',
        caption: '附加数据只校验、不加密。这里讲通用原理，本项目的聊天帧不单独传送 Nonce。',
      },
      {
        n: '04', title: '队友核对标签', tag: '接收端',
        text: '队友先看外层序号是否符合预期，再用对应密钥和 Nonce <b>一起完成解密和标签核验</b>。只有标签核验通过，解密结果才能交给聊天程序。',
        board: 'outcomes',
        caption: '这里演示接收规则。本机已写出，仍无法由此判断服务器是否转发、队友是否收到。',
      },
    ],
    footer: '返回后保留「本次发送」和当前播放位置，不会重新发送消息。',
  },
  handshake: {
    title: '看懂 <em>Noise XX</em> 握手',
    lead: '双方各自留下私钥，只交换公开信息，再独立算出同一个共享秘密。',
    journey: ['你 · 发起方', '发出临时公钥与握手消息', '房间服务', '只转发握手记录', '队友 · 应答方', '回应并完成协商'],
    items: [
      { n: '01', title: '准备临时密钥对', tag: '发起方', text: '每一端都先生成只用于本次握手的临时密钥对。<b>私钥不离开本机</b>，公钥可以发送给对方。', board: ['key', '本机临时私钥', '不发送', '公钥', '随握手消息交换', '对方公钥', '用于计算共享秘密'], caption: '临时密钥让每次会话使用新的材料，旧会话不能复用。' },
      { n: '02', title: '交换公开消息', tag: 'Noise XX', text: '发起方与应答方按 Noise XX 模式交互。房间服务只转发握手记录，<b>不参与计算共享秘密</b>。', board: ['message', '发起方消息', '携带公钥与认证数据', '中继转发', '不读取秘密', '应答方消息', '回传并确认'], caption: '握手只用于建连与密钥派生，不夹带聊天正文。' },
      { n: '03', title: '双方各自计算', tag: '共享秘密', text: '双方使用本端临时私钥和对方公钥独立计算，得到<b>同一个共享秘密</b>。算法细节在右栏只作为教学示意。', board: ['pulse', '本端私钥', '保留在本机', 'X25519', '结合对方公钥', '共享秘密', '两端结果一致'], caption: '私钥和共享秘密不会出现在页面、日志或导出里。' },
      { n: '04', title: '派生双向密钥', tag: 'SHA-256 / HKDF', text: '握手完成后，双方从共享秘密和握手上下文派生<b>两个方向</b>的会话密钥，再进入指纹核验。', board: ['shield', '共享秘密', '加上握手上下文', '派生方向密钥', '发送 / 接收各一把', '进入核验', '指纹比对'], caption: '每次新会话重新协商；协商失败时停止聊天，游戏仍可继续。' },
    ],
    footer: '本页是教学示意，不展示真实密钥材料；实际页面按客户端事件更新。',
  },
  fingerprint: {
    title: '看懂 <em>指纹核验</em>',
    lead: '握手摘要指纹来自本次会话。双方通过另一条可信渠道比对后，才能解锁发送。',
    journey: ['你', '本机计算握手摘要指纹', '可信渠道', '当面或已信任渠道比对', '队友', '各自核对并发送加密确认'],
    items: [
      { n: '01', title: '得到本次会话指纹', tag: '本地展示', text: '握手结束后，双方在专门核验界面看到同一个<b>握手摘要指纹</b>。右栏只展示核验状态，不把完整指纹放进普通面板或回放。', board: ['key', '本次握手记录', '包含房间、战斗、双方与会话代次', 'SHA-256', '生成摘要', '完整指纹', '只在核验界面展示'], caption: '显示名、房号和服务器的确认标志都不能代替指纹核对。' },
      { n: '02', title: '通过可信渠道比对', tag: '带外核验', text: '双方当面扫码，或通过已经信任的独立渠道核对完整指纹。不一致、取消或超时都会结束本次协商。', board: 'outcomes', caption: '不一致或缺少可信渠道时，不发送明文，也不解锁输入框。' },
      { n: '03', title: '发送加密确认', tag: '序号 1', text: '本端核对一致后，通过刚建立的加密会话发送一条确认记录。<b>确认帧不计入聊天消息</b>。', board: ['message', '本端核对通过', '发送加密确认', '认证加密', '占用方向序号 1', '等待对方确认', '两端都确认才解锁'], caption: '确认记录同样通过认证加密，不能被伪造或重放。' },
      { n: '04', title: '双方确认后解锁', tag: '发送控制', text: '本端核对完成并收到对方加密确认后，发送按钮才解锁。关闭或失败时清空当前聊天内容与草稿。', board: ['lock', '本端已核对', '第一把锁', '对方已确认', '第二把锁', '发送解锁', '仍不回退明文'], caption: '任何时候都不会回退到明文发送。' },
    ],
    footer: '教学示意。实际指纹只在专门核验界面显示，不会出现在导出或截图中。',
  },
  cert: {
    title: '看懂 <em>证书与主机名</em>',
    lead: '证书可信、名称匹配是两个独立条件；两者都通过，客户端才继续握手。',
    journey: ['浏览器', '检查证书信任链', '服务器证书', '核对服务器名称', '连接结果', '通过或停止握手'],
    items: [
      { n: '01', title: '证书由谁签发', tag: '信任链', text: '客户端先检查证书是否由受信任的证书颁发机构签发，并验证签名与有效期。自签名证书不在信任列表中。', board: ['certificate', '服务器证书', '检查签发者', '信任链', '逐级验证签名', '可信 / 不可信', '不可信则停止'], caption: '只有“超时”不能断定证书出错；应显示未判定或连接失败类别。' },
      { n: '02', title: '证书是否属于这台服务器', tag: '主机名', text: '即使证书可信，还要核对证书里的服务器名称是否与当前访问的主机一致。名称不符时握手中止。', board: ['check', '证书可信', '继续检查名称', '主机名', '与目标地址比对', '匹配', '继续连接'], caption: '证书验证和聊天指纹核验是两个不同步骤。' },
      { n: '03', title: '拒绝与对比', tag: '结果', text: '不受信任证书与主机名不符会返回不同的错误码。观察节点停留在哪一步，以及握手是否被中止。', board: 'outcomes', caption: '本机明文 WS 没有 TLS 握手；证书探针只说明该次测试连接的结果。' },
      { n: '04', title: '证书不是聊天身份', tag: '边界', text: '证书确认服务器身份；聊天队友身份由端到端握手指纹核验。两者不能互相替代。', board: ['shield', '服务器证书', '确认服务器身份', '握手指纹', '确认队友身份', '分开显示', '不混为一个节点'], caption: 'TLS 保护客户端到服务器的连接；聊天内容另有端到端保护。' },
    ],
    footer: '教学示意。实际结果按本次探针的连接事件展示。',
  },
  dedup: {
    title: '看懂 <em>重复出牌</em>',
    lead: '同一条出牌请求重复到达时，服务器按请求 ID 找到第一次的裁决，不会再次结算。',
    journey: ['客户端', '重发同一请求 ID', '服务器', '查重并返回原裁决', '牌桌', '只结算一次'],
    items: [
      { n: '01', title: '第一次到达', tag: '正常结算', text: '出牌请求带唯一请求 ID。服务器解析、校验权限与规则后提交状态，并保存请求 ID 与结果。', board: ['play', '第一次请求', '请求 ID · 卡牌 · 目标', '规则校验', '扣能量、扣生命', '提交', '保存原裁决'], caption: '第一次请求正常进入权威结算。' },
      { n: '02', title: '原样重发', tag: '同号同内容', text: '客户端重发相同请求 ID 和相同内容。服务器发现记录已存在，直接返回第一次的裁决和当前快照。', board: ['repeat', '相同请求 ID', '内容也相同', '查重命中', '读取原裁决', '直接返回', '不再扣能量'], caption: '重复请求只回原裁决，不重复造成伤害或消耗。' },
      { n: '03', title: '同号改内容', tag: '冲突拒绝', text: '如果请求 ID 相同但内容被改过，服务器拒绝这次请求，避免把两次不同操作混成一次。', board: 'outcomes', caption: '服务器不会把冲突请求当成新的出牌。' },
      { n: '04', title: '观察牌桌', tag: '版本号', text: '比较前后两次的能量、守卫生命和状态版本号：只有第一次使版本号增加一次。', board: ['database', '第一次', '能量 3→2、生命 60→54', '版本号 +1', '第二次重发', '返回原结果', '状态不变'], caption: '同号同内容不会再次修改牌桌。' },
    ],
    footer: '教学示意。真实实验请在左侧进入「重复出牌」。',
  },
  forged: {
    title: '看懂 <em>伪报伤害</em>',
    lead: '玩家可以选择卡牌和目标，但伤害由服务器按规则计算；多余字段会在解析阶段被拒绝。',
    journey: ['客户端', '附加 damage=9999', '服务器解析', '发现未知字段并拒绝', '牌桌', '生命与能量保持原值'],
    items: [
      { n: '01', title: '消息里多填了什么', tag: '输入边界', text: '正常出牌只包含卡牌、目标和当前回合。模仿攻击会在消息里额外加入 <b>damage</b>、<b>energy</b> 或 <b>hp</b> 字段。', board: ['code', '正常出牌', '卡牌 · 目标 · 回合', '多余字段', 'damage / energy / hp', '拒绝', '未知字段'], caption: '客户端可以提交选择，但不能决定规则计算出的结果。' },
      { n: '02', title: '解析阶段拦截', tag: 'UNKNOWN_FIELD', text: '服务端按严格字段表解析消息，发现额外字段就直接拒绝，不进入战斗规则计算。', board: ['terminal', 'JSON 消息', '严格解析', '拒绝多余字段', '返回错误码', 'UNKNOWN_FIELD', '不修改状态'], caption: '服务器权威规则不接受客户端自报伤害。' },
      { n: '03', title: '前后状态对照', tag: '没有副作用', text: '对比拒绝前后的守卫生命、能量、手牌和状态版本号，全部保持不变。', board: 'outcomes', caption: '请求被拒绝后，牌桌不产生任何变化。' },
      { n: '04', title: '与途中篡改区分', tag: '课堂对照', text: '伪报伤害是<b>发送前</b>多填了不允许的字段，由服务器解析时拒绝；途中篡改是<b>发出后</b>数据改变，由接收端认证标签拦截。', board: ['shield', '发送前多填字段', '服务器解析拒绝', '对比', '发出后内容改变', '接收端认证失败', '分别处理'], caption: '两种实验发生在不同位置，不应混为一个节点。' },
    ],
    footer: '教学示意。真实实验请在左侧进入「伪报伤害」。',
  },
  transit: {
    title: '看懂 <em>途中篡改</em>',
    lead: '数据在途中被改动后，接收端用认证标签发现不匹配，丢弃这个包，不交给游戏或聊天。',
    journey: ['发送端', '加密并生成认证标签', '传输途中', '内容被修改', '接收端', '标签不符并拒收'],
    items: [
      { n: '01', title: '发送前已经加密', tag: '认证加密', text: '发送端用会话密钥加密正文，并生成与密文绑定的认证标签。标签和密文一起发出。', board: ['lock', '明文', '不直接发送', 'AES-GCM', '加密并认证', '密文 + 标签', '一起传输'], caption: '认证标签不是普通校验和，它依赖只有两端掌握的密钥。' },
      { n: '02', title: '途中改动一个字节', tag: '教学样本', text: '样本中把正文密文的一个字节翻转。服务器只按外层信息转发，没有聊天密钥，不会重新计算内层标签。', board: ['alert', '原始密文', '翻转一个字节', '被改的密文', '标签仍是原标签', '不匹配', '认证会失败'], caption: '这里只展示教学样本，不发送数据或改写真实对局。' },
      { n: '03', title: '接收端核对标签', tag: '完整性', text: '接收端用同一把密钥和 Nonce 验证认证标签。改动后的密文与原标签不匹配，认证失败。', board: 'outcomes', caption: '外层序号只能说明顺序，不能修复被改动的正文。' },
      { n: '04', title: '丢弃而不交付', tag: '结果', text: '认证失败的记录被丢弃，聊天窗不显示正文；如果后续重传成功，以实际回执为准，不把被改的包当成一次成功通信。', board: ['cross', '标签不符', '拒绝交付', '停止这条记录', '不更新聊天窗', '保留证据', '记录失败原因'], caption: '失败处理不会跳过缺失记录继续解密。' },
    ],
    footer: '教学示意。真实回放不会注入或修改数据。',
  },
  order: {
    title: '看懂 <em>重放与断档</em>',
    lead: '双方各自连续编号。比预期小的序号已经处理过，比预期大的序号说明中间有缺口。',
    journey: ['发送端', '连续编号 1、2、3…', '接收端', '核对预期序号', '处理', '忽略重复或发现缺口'],
    items: [
      { n: '01', title: '每个方向连续编号', tag: '序号', text: '每个方向的记录从 1 开始递增，确认帧占序号 1，后续文本和标记从 2 开始。', board: ['repeat', '发送序号', '+1 连续递增', '接收预期', '只接受下一个', '一致', '更新进度'], caption: '序号不能回绕，也不能复用。' },
      { n: '02', title: '重复记录', tag: '小于预期', text: '已经在等第 4 条时又收到第 3 条。序号小于预期，说明这条已经处理过。', board: ['repeat', '预期 4', '已处理到 3', '收到 3', '小于预期', '忽略', '继续等 4'], caption: '重复记录不再次显示，也不调用解密。' },
      { n: '03', title: '出现缺口', tag: '大于预期', text: '预期第 4 条却直接收到第 5 条。中间缺了记录，接收端不能猜测或跳过缺失内容继续解密。', board: ['alert', '预期 4', '实际收到 5', '缺口 1 条', '停止本次聊天', '重新核验', '不推断正文'], caption: '缺口时停止本次聊天并要求重新核验。' },
      { n: '04', title: '旧代记录', tag: '会话代次', text: '重新协商会分配更大的聊天代次。旧代记录直接丢弃，不会关闭或影响新会话。', board: 'outcomes', caption: '新流不续投旧代的数据、回执或关闭通知。' },
    ],
    footer: '教学示意。真实页面按实际事件记录序号与方向。',
  },
  expired: {
    title: '看懂 <em>过期标记</em>',
    lead: '认证只能确认记录可信，还要核对它是否属于当前战斗和回合。',
    journey: ['发送端', '标记绑定战斗与回合', '接收端', '认证与时效检查', '聊天窗', '过期则不显示'],
    items: [
      { n: '01', title: '标记带回合信息', tag: '密文内部', text: '“集火”“求治疗”两种标记在密文内携带本场战斗 ID 和发送时回合，接收端按权威快照核对。', board: ['message', '标记', '集火 / 求治疗', '密文内', '绑定战斗与回合', '接收端', '核对当前快照'], caption: '正文和标记类型都在密文内。' },
      { n: '02', title: '认证通过之后', tag: '时效', text: '标签核验通过只说明记录可信。接收端还要核对当前战斗和回合；上回合的标记已经过期。', board: ['shield', '认证通过', '记录可信', '时效检查', '是否当前回合', '过期', '不显示'], caption: '过期标记不显示，但序号照常前进。' },
      { n: '03', title: '普通文字不按回合过期', tag: '边界', text: '普通聊天文字不绑定回合，仍按聊天会话的连续序号处理；只有战术标记带战斗与回合字段。', board: ['message', '普通文字', '不按回合过期', '战术标记', '核对当前回合', '分别处理', '不混淆'], caption: '过期标记消耗本条序号，不展示。' },
      { n: '04', title: '观察当前回合', tag: '结果', text: '在聊天窗里只显示仍适用于当前回合的标记；过期标记不显示，但不等于认证失败。', board: 'outcomes', caption: '过期不是篡改；两者在右栏有不同结果码。' },
    ],
    footer: '教学示意。真实实验按跨回合样本展示。',
  },
  rate: {
    title: '看懂 <em>发送限速</em>',
    lead: '在加密前检查发送次数和队列空间；超限提示未发送，不消耗新序号。',
    journey: ['发送端', '加密前检查限速与队列', '限流器', '允许或拦截', '接收/中继', '未发送则不占序号'],
    items: [
      { n: '01', title: '每秒最多五条', tag: '滚动窗口', text: '每位发送者滚动 1 秒内最多发送 5 条用户消息。第 6 条在加密前被拦下，提示“未发送”。', board: ['activity', '最近 1 秒', '统计已发送消息', '限流器', '第 6 条', '未发送', '不消耗新序号'], caption: '确认帧单独占配额，不计入每秒 5 条用户消息。' },
      { n: '02', title: '每方向最多排队 16 条', tag: '队列容量', text: '每个方向待发、传输排队和写出中合计最多 16 帧。队列满时拒绝继续入队，不跳过记录。', board: ['layers', '待发送队列', '最多 16 帧', '新记录', '队列已满', '拒绝', '未发送提示'], caption: '已加密记录也不能越过队列上限。' },
      { n: '03', title: '手动重试', tag: '不自动重发', text: '超限后草稿保留，编辑或稍后手动重试；仍可正常出牌和结束回合。', board: ['repeat', '超限提示', '草稿保留', '窗口恢复', '手动重试', '重新检查', '允许时正常写出'], caption: '限流不会阻塞游戏收发。' },
      { n: '04', title: '观察到什么', tag: '证据', text: '右栏只显示本次发送是否写出以及异常原因；没有服务端或接收端记录时保持未观测，不补画成功路径。', board: 'outcomes', caption: '未发送的记录不生成新的消息事件或序号。' },
    ],
    footer: '教学示意。真实页面按本机限流事件更新。',
  },
};

function journeyHtml(items, icons = ['users', 'send', 'users']) {
  const pairs = [];
  for (let i = 0; i < items.length; i += 2) pairs.push([items[i], items[i + 1]]);
  return pairs.map(([name, desc], i) => `${i ? '<span class="journey-arrow">→</span>' : ''}<div class="journey-chip"><span class="journey-icon">${icon(icons[i] ?? 'users')}</span><div><b>${esc(name)}</b><small>${esc(desc)}</small></div></div>`).join('');
}

function boardHtml(board) {
  if (board === 'xor') {
    return `<div class="guide-board compare"><div class="xor-case"><span><b>1</b><i>⊕</i><b>1</b><i>=</i><b>0</b></span><small>两位相同</small></div><s></s><div class="xor-case alt"><span><b>0</b><i>⊕</i><b>1</b><i>=</i><b>1</b></span><small>两位不同</small></div></div>`;
  }
  if (board === 'outcomes') {
    return `<div class="guide-board outcomes"><div class="out-row ok">${icon('check')}<b>一致 / 通过</b><span>继续下一个检查，全部通过才交付。</span></div><div class="out-row bad">${icon('alert')}<b>不一致 / 失败</b><span>拒绝这条记录，不显示正文，异常拦截。</span></div></div>`;
  }
  const [iconA, aTitle, aSub, iconB, bTitle, bSub, iconC, cTitle, cSub] = board;
  return `<div class="guide-board recipe"><div class="recipe-cell"><span class="recipe-label">${icon(iconA)}${esc(aTitle)}</span><small>${esc(aSub)}</small></div><span class="recipe-arrow">→</span><div class="recipe-cell engine"><span class="recipe-label">${icon(iconB)}${esc(bTitle)}</span><small>${esc(bSub)}</small></div><span class="recipe-arrow">→</span><div class="recipe-cell"><span class="recipe-label">${icon(iconC)}${esc(cTitle)}</span><small>${esc(cSub)}</small></div></div>`;
}

function guideHtml(key) {
  const g = chapters[key] ?? chapters.hybrid;
  const items = g.items.map(item => `
    <article class="guide-chapter">
      <header class="guide-chapter-head"><span class="guide-step">${item.n}</span><h3>${esc(item.title)}</h3><span>${esc(item.tag)}</span></header>
      <p>${item.text}</p>
      ${boardHtml(item.board)}
      <p class="guide-caption">${esc(item.caption)}</p>
    </article>`).join('');
  return `<header class="guide-head"><div class="guide-kicker"><span class="guide-dot"></span>安全实验 <span class="guide-chev">›</span> ${esc(g.title.replace(/<[^>]+>/g, ''))}</div><button type="button" class="guide-close" id="guide-close" aria-label="关闭原理图解">${icon('close')}</button></header>
    <div class="guide-title"><h2 id="guide-title">${g.title}</h2><p>${esc(g.lead)}</p><span class="guide-tag">${icon('eye')}原理图解 · 教学示意</span></div>
    <div class="guide-journey">${journeyHtml(g.journey, g.journeyIcons)}</div>
    <div class="guide-grid">${items}</div>
    <footer class="guide-foot"><span>${icon('pause')}动画与当前场景状态保留</span><span class="guide-foot-note">${esc(g.footer)}</span><button type="button" class="guide-back" id="guide-back">${icon('arrow')}返回当前页面</button></footer>`;
}

function renderFlowVisual(target, data) {
  const steps = data.flow ?? [];
  const labels = data.flowLabels ?? ['本机处理', '按证据更新', '接收端核验'];
  target.innerHTML = steps.map((name, i) => {
    const sub = data.flowSub?.[i] ?? (i === 0 ? '本机 / 发送方' : i === steps.length - 1 ? '接收方' : '中继 / 房间服务');
    return `${i ? `<span class="focal-arrow"><small>${esc(labels[i - 1] ?? '')}</small><i></i></span>` : ''}<div class="focal-node ${i === 0 ? 'active' : ''}"><span class="focal-node-icon">${icon(i === 0 ? 'message' : i === steps.length - 1 ? 'users' : 'server')}</span><b>${esc(name)}</b><small>${esc(sub)}</small></div>`;
  }).join('');
}

function renderPrinciple(target, data) {
  target.innerHTML = (data.principles ?? []).map(([title, tag, text]) => `<section class="principle-col"><h4>${icon('check')}${esc(title)}</h4><span>${esc(tag)}</span><p>${esc(text)}</p></section>`).join('');
}

function currentSample() {
  return document.querySelector('[data-chat-sample].active')?.dataset.chatSample ?? 'send';
}

function renderFocal(data) {
  const step = $('#chat-focal-step');
  if (!step) return;
  step.textContent = data.step ?? '05';
  const title = $('#chat-focal-title');
  if (title) title.textContent = data.title ?? '混合加密原理';
  const flow = $('#chat-focal-flow');
  if (flow) renderFlowVisual(flow, data);
  const principles = $('#chat-focal-principles');
  if (principles) renderPrinciple(principles, data);
}

let chatSummary = null;

const stateLabels = s => {
  if (!s) return ['尚未开启聊天', '握手后双方核对指纹'];
  if (s.ended) return [s.error ? '聊天已停止' : '聊天已结束', '重新开启需要重新核验'];
  if (s.available === false) return ['当前入口不支持', '发送保持锁定，不会回退明文'];
  if (s.pending && !s.started) return ['等待队友同意', '对方同意后开始握手'];
  if (!s.started) return ['尚未开启聊天', '握手后双方核对指纹'];
  if (!s.hasFingerprint) return ['等待握手摘要', '客户端密码库完成握手后显示'];
  if (!s.localVerified) return ['待本机核对指纹', '请在聊天核验区比对完整指纹'];
  if (!s.peerConfirmed) return ['等待对方确认', '本端已核对，等待加密确认'];
  if (!s.confirmSent) return ['准备发送加密确认', '仍不能发送正文'];
  return ['双方已确认', '加密通道已解锁'];
};

function updateSummaries() {
  const transport = $('#summary-transport');
  const transportNote = $('#summary-transport-note');
  if (transport) {
    const tag = ($('#transport-tag')?.textContent ?? '').trim();
    transport.textContent = tag || '尚未连接';
    if (transportNote) transportNote.textContent = /QUIC/i.test(tag) ? '实际入口：QUIC' : /TLS|WSS/i.test(tag) ? '实际入口：TLS' : '实际入口：本机明文 WS';
  }
  const protect = $('#summary-protect');
  const protectNote = $('#summary-protect-note');
  if (protect) protect.textContent = 'Noise XX · AES-GCM';
  if (protectNote) protectNote.textContent = chatSummary?.started ? '按客户端实际会话事件更新' : '教学示意：聊天协议与 TLS 分开';
  const [identity, identityNote] = stateLabels(chatSummary);
  const idEl = $('#summary-identity');
  if (idEl) idEl.textContent = identity;
  const idNote = $('#summary-identity-note');
  if (idNote) idNote.textContent = identityNote;
}

function updateFromTrace(detail) {
  if (detail?.summary) chatSummary = detail.summary;
  updateSummaries();
  const events = detail?.events ?? [];
  const lastEncrypt = [...events].reverse().find(event => event.node === 'encrypt');
  const sendEl = $('#summary-send');
  const sendNote = $('#summary-send-note');
  if (sendEl) {
    const state = chatSummary;
    sendEl.textContent = state?.error === 'AUTH_FAILED' ? '认证失败' : lastEncrypt ? (lastEncrypt.result === 'written' ? '本机已写出' : '本机已封装') : '尚未发送';
    if (sendNote) sendNote.textContent = state?.error === 'AUTH_FAILED' ? '已拦截，不交付正文' : lastEncrypt ? '只确认本机写出，不代表队友已读' : '只按本机实际证据更新';
  }
  const selected = detail?.selected;
  if (selected && NODE_VIEW[selected]) renderFocal(NODE_VIEW[selected]);
  else renderFocal(SAMPLE_VIEW[currentSample()] ?? SAMPLE_VIEW.send);
  if (detail?.activity) followTopic('chat');
}

let sceneActive = null;
let currentTopic = 'chat';
let guideVisible = false;
let pendingAutoTopic = null;

function setTopic(kind, { scroll = true } = {}) {
  if (!['chat', 'cert', 'play'].includes(kind)) return;
  currentTopic = kind;
  document.querySelectorAll('[data-flow-tab]').forEach(button => {
    const active = button.dataset.flowTab === kind;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  if (!scroll) return;
  const target = { chat: '#flow-chat-section', cert: '#flow-cert-section', play: '#flow-play-section' }[kind];
  document.querySelector(target)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function followTopic(kind) {
  if (!['chat', 'cert', 'play'].includes(kind)) return;
  if (guideVisible) {
    pendingAutoTopic = kind;
    return;
  }
  if (currentTopic === kind) return;
  setTopic(kind, { scroll: true });
}

function updateScaleLayout() {
  const shell = document.querySelector('.app-shell');
  if (!shell) return;
  const scale = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')) || 1;
  const compact = window.innerWidth / scale <= 1200;
  const changed = shell.classList.contains('compact-zoom') !== compact;
  shell.style.setProperty('--compact-drawer-height', `${Math.max(240, Math.round(window.innerHeight / scale - 72))}px`);
  shell.classList.toggle('compact-zoom', compact);
  if (changed) document.querySelector('#flow-panel')?.classList.remove('open');
}

function bindGuide() {
  const overlay = $('#guide-overlay');
  const dialog = $('#guide-dialog');
  if (!overlay || !dialog) return;
  let lastFocus = null;
  const close = () => {
    overlay.hidden = true;
    guideVisible = false;
    document.body.classList.remove('guide-open');
    if (sceneActive) document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el === sceneActive));
    lastFocus?.focus?.();
    if (pendingAutoTopic) {
      const kind = pendingAutoTopic;
      pendingAutoTopic = null;
      followTopic(kind);
    }
  };
  const open = kind => {
    lastFocus = document.activeElement;
    dialog.innerHTML = guideHtml(kind);
    overlay.hidden = false;
    guideVisible = true;
    document.body.classList.add('guide-open');
    dialog.querySelector('#guide-close')?.focus();
  };
  document.addEventListener('click', event => {
    const opener = event.target.closest('[data-guide], #open-aes-guide');
    if (opener) {
      event.preventDefault();
      const kind = opener.dataset.guide ?? 'hybrid';
      if (opener.classList.contains('nav-item')) document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el === opener));
      open(kind);
      return;
    }
    if (event.target.closest('#guide-close, #guide-back') || event.target === overlay) close();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !overlay.hidden) {
      event.preventDefault();
      close();
    }
    if (event.key === 'Tab' && !overlay.hidden) {
      const focusable = [...dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(el => !el.disabled);
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
}

function bindPanel() {
  document.querySelectorAll('[data-flow-tab]').forEach(button => {
    button.addEventListener('click', () => {
      pendingAutoTopic = null;
      setTopic(button.dataset.flowTab, { scroll: true });
    });
  });
  document.querySelectorAll('[data-chat-sample]').forEach(button => {
    button.addEventListener('click', () => {
      document.querySelectorAll('[data-chat-sample]').forEach(other => {
        const active = other === button;
        other.classList.toggle('active', active);
        other.setAttribute('aria-pressed', String(active));
      });
      renderFocal(SAMPLE_VIEW[button.dataset.chatSample] ?? SAMPLE_VIEW.send);
    });
  });
  document.addEventListener('click', event => {
    const scene = event.target.closest('[data-scene]');
    if (!scene) return;
    sceneActive = scene;
    pendingAutoTopic = null;
    document.querySelectorAll('[data-guide]').forEach(el => el.classList.remove('active'));
    const tab = { cert: 'cert', duplicate_request: 'play', forged_value: 'play' }[scene.dataset.scene] ?? 'chat';
    setTopic(tab, { scroll: false });
  });
  const tag = $('#transport-tag');
  if (tag) new MutationObserver(updateSummaries).observe(tag, { childList: true, subtree: true, characterData: true });
}

export function initRedesign() {
  sceneActive = document.querySelector('.nav-item[data-scene].active') ?? document.querySelector('.nav-item[data-scene]');
  const activeTab = document.querySelector('[data-flow-tab].active')?.dataset.flowTab;
  if (activeTab && ['chat', 'cert', 'play'].includes(activeTab)) currentTopic = activeTab;
  bindGuide();
  bindPanel();
  document.addEventListener('sgl-chat-state', event => {
    if (event.detail?.summary) chatSummary = event.detail.summary;
    updateSummaries();
  });
  document.addEventListener('sgl-chat-trace', event => updateFromTrace(event.detail));
  document.addEventListener('sgl-focus-topic', event => followTopic(event.detail?.topic));
  window.addEventListener('resize', updateScaleLayout);
  new MutationObserver(updateScaleLayout).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  updateScaleLayout();
  renderFocal(SAMPLE_VIEW.send);
  updateSummaries();
}