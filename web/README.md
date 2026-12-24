# SecureGameLink Web Demo

版本：0.1.0　日期：2026-10-19

左侧选实验，右侧跟随节点动画观察证书验证、消息保护与服务端校验，中央牌桌显示操作结果。

## 环境和启动

需要 Node.js 22+、npm、OpenSSL。已在 Windows、本机 Chrome、Node.js 24.15.0 验证。其他平台应安装相应依赖并重新执行测试，不预先宣称支持。

在仓库根目录执行：

```powershell
node --version
openssl version
npm ci
npm start
```

访问 [http://127.0.0.1:3000](http://127.0.0.1:3000)。服务端仅监听 127.0.0.1，前端资源与 WebSocket 同源，无 CDN 或外部字体请求。首次启动会在临时目录生成两个实验 TLS 证书，加载后立即删除临时文件，私钥仅在运行进程内保留。

如 OpenSSL 未在 PATH，可指定完整可执行文件：

```powershell
$env:OPENSSL_PATH = 'C:\Program Files\Git\usr\bin\openssl.exe'
npm start
```

程序提供自己的最小 OpenSSL 配置，不依赖机器上默认 openssl.cnf 的位置。生成失败时明确报错，不伪造证书实验结果。

端口占用可换端口：

```powershell
$env:PORT = '3001'
npm start
```

使用终端 Ctrl+C 停止服务。对局与幂等记录不持久化，停止或重启即失效。

## 三类核心实验

选好场景后点击「确认开始」。切换会中止旧对局、清空轨迹并启用独立房间或 TLS 端点。点击节点可查看说明。

| 场景与操作 | 观察右侧节点 | 核对结果 |
|---|---|---|
| **证书验证**　先看自动验证结果，再选「主机名不符」并点「运行探针」 | 「服务器证书验证」标注为「服务端 TLS 探针」 | 两次分别返回 `DEPTH_ZERO_SELF_SIGNED_CERT` 和 `ERR_TLS_CERT_ALTNAME_INVALID`，均未入房。 |
| **重复请求**　出牌后先「重播当前轨迹」，再点「重发上次请求」 | 首次出牌有「权威状态提交」。重播只播放原动画，重发则在「重复请求检查」处识别相同的 `command_id` 和内容。 | 重发返回原裁决和当前快照，能量、生命和房间版本不再变化。 |
| **数值伪造**　选择伤害、能量或生命值并点「注入请求」 | 「消息解析」拒绝额外的 `damage`、`energy` 或 `hp` 字段 | 返回 `UNKNOWN_FIELD`，牌局不变。这次拒绝来自服务端的字段检查。 |

出牌后点击「链路加密原理」，切换 TLS 1.3、X25519、HKDF 和 AES-256-GCM。教学节点讲原理，运行时节点显示操作和回执。暂停、调速、重播和切换主题均不发送请求。

## 本次连接与这次出牌

右栏分为上下两块：「本次连接」展示这一次连接本身的 5 步摘要（开始连接 → 服务器身份验证 → 临时密钥协商 → HKDF 密钥派生 → 连接就绪），「这次出牌」继续按回执播放每张牌的轨迹。两者互不影响，点击连接节点可在下方查看原理与本次观测。

- 一次连接只生成一条 `connection` 轨迹：同一连接连续出牌复用同一份握手摘要，只有切换场景或重新连接才会换新的 `CONN` 编号。
- 当前本机 WS 明文连接下，浏览器只能观测到「开始连接」和「连接就绪」；协商参数显示「未报告」，服务器身份验证显示「未报告」，临时密钥协商和密钥派生标为「教学示意」。这些步骤不伪造观测值。
- 连接超时或断开时显示「连接失败 · 连接超时 / 传输错误 / 原因未确认」，失败之后的步骤留空，不会被当作证书通过或被拒。
- 「导出本次事件记录」在原有 `traces` 之外新增顶层 `connection` 字段，包含 `trace_id`、`status`、`code` 与符合连接事件 Schema 的 `events`，不改变既有 `traces` 的内容。

细节与验证见 [D-01 连接与出牌双轨迹](../docs/progress/D-01-连接与出牌双轨迹.md)。

证书实验由同一进程中的 Node.js 客户端和服务端通过双向流完成 TLS 1.3 握手。探针保持 `rejectUnauthorized=true`，不接受外部目标。结论只适用于测试连接。

## 单人体验

1. 点击「快速体验」，服务端新建房间、加入 AI 并开始战斗。
2. 点击卡牌。攻击默认选敌人、防御默认选自己；治疗需要点击自己或队友。
3. 点击「确认出牌」。能量、生命与手牌在服务端回执后更新。
4. 点击「结束回合」，AI 随后出牌并结束自己的回合，再执行敌方行动。
5. 敌人生命降到 0 即胜利；双方阵亡为失败。「再来一局」重新生成战斗。

卡牌共四种：火花突击（1 费/6 伤害）、铁壁（1 费/5 格挡）、战地修复（1 费/4 治疗）、重脉冲（2 费/11 伤害）。每人 9 张固定牌、每回合 3 能量、抽至 5 张；敌方每回合对每个存活玩家造成 6 点原始伤害。双方在玩家阶段自由操作，均结束后敌方行动。

## 两个真实玩家联机

1. 第一个窗口点击「双人联机」，填写名字，选择创建房间。
2. 点击「邀请队友」打开第二个窗口，房间 ID 自动带入；也可复制完整房间 ID 手动加入。
3. 双方分别点击「准备」，房主点击「开始战斗」。
4. 每个连接只收到自己的手牌；共享公开生命、能量、敌人状态和战斗记录。
5. 任一玩家离开或关闭窗口，进行中的战斗中止；不支持断线续局。

不使用 localStorage 共享身份，也不在同一前端切换双方权威状态。两个窗口的玩家由服务端各自连接绑定，没有账号登录体系。

## 传输边界与可选 HTTPS/WSS

默认本机 HTTP/WS **未加密**。顶栏显示“本机 WS · 明文”，启用 HTTPS 后显示“本机 WSS · TLS”。

需要本机 HTTPS/WSS 时：

```powershell
npm run certs
$env:SGL_TLS_CERT = (Resolve-Path 'local-data/certs/localhost-cert.pem').Path
$env:SGL_TLS_KEY = (Resolve-Path 'local-data/certs/localhost-key.pem').Path
npm start
```

显式在操作系统/浏览器中信任本机生成的公共证书后，访问 [https://localhost:3000](https://localhost:3000)。不要在浏览器警告页点击跳过，也不要关闭验证。测试证书的 SAN 是 localhost；若用 IP 访问而证书不含该 IP，会被正确拒绝。私钥不能入库或发给其他玩家。停止该次运行后可清除两个 SGL_TLS_* 环境变量恢复默认 HTTP。

浏览器出牌轨迹没有提供实际密钥交换组或加密套件。四个教学主题讲解协议原理，不表示本次出牌执行了整套握手。当前游戏走 WebSocket，QUIC、指定套件与组核验、正式五轮性能实验仍待完成。

## 测试与证据

```powershell
npm test
npm run test:e2e
npm run test:traces
npm audit
```

单元/集成使用 Node 内建测试和真实 WebSocket/TLS，覆盖原子规则、去重、世代、牌堆守恒、快照隐私、断线与证书。浏览器测试使用 Playwright，优先查找本机 Chrome/Edge；可用 CHROME_PATH 指定可执行文件。没有系统浏览器时可先 `npx playwright install chromium`。

浏览器测试在测试进程内自动启动本机服务并在结束时停止，不依赖系统进程树查询或批量结束。运行前停止手动占用 3000 的服务；确需复用时可设置 SGL_E2E_REUSE=1，并确认该服务是当前代码。截图在 artifacts/screenshots，失败 trace 在 test-results。服务端脱敏 JSONL 保存在 artifacts/logs，前端「导出本次事件记录」下载本连接最近 32 条轨迹，不包含原始请求、完整手牌或密钥。

已验证结果和未完成范围详见 [Web 适配与验证](../docs/11-Web初版适配与验证.md)。Web 回归只覆盖现有功能，正式性能验收另行采样。

## 代码入口

- [页面初始化](public/main.mjs)加载[交互控制器](game/controller.mjs)和[游戏视图](game/view.mjs)，[播放器](visualization/player.mjs)只处理轨迹、回放和导出。
- [会话](transport/session.mjs)管理 Hello、回执、超时和请求编号，[WebSocket 适配器](transport/websocket.mjs)只收发文本。
- [Node 入口](../server/index.mjs)装配[连接](../server/transport/websocket.mjs)、[证书探针](../server/security/tls-lab.mjs)与[房间服务](../server/room/game.mjs)。[协议解析](../protocol/request.mjs)和[战斗规则](../server/game/domain.mjs)分别校验消息结构和牌效。
- [服务端与网络测试](../tests)和[浏览器回归](../tests/e2e)统一从仓库根目录运行。
