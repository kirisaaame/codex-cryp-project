# Web 初版适配与验证记录

Web 0.1.0 · 本机与局域网集成记录

## 1. 实现目标与边界

联机对局用于触发密码学教学。右侧节点按回执显示裁决，独立 TLS 探针演示服务器证书校验，链路加密主题讲解算法过程。

实际技术：原生 HTML/CSS/ES Modules、Node.js 22+、ws 8.23.4、Ajv 8.20.0、Playwright 1.56.1。版本由 package-lock.json 固定。无前端构建步骤、无数据库、无第三方运行时资源请求。

## 2. 已完成范围

- FR-01/08/09　左侧选场景，中央显示牌局，右侧播放节点动画。点击节点查看执行方和结果，点击「链路加密原理」切换[四个主题](04-安全实验与教学事件设计.md#11-玩家从右栏学到什么)。暂停、调速和重播只影响播放。窄屏可展开侧栏。
- FR-07　独立 TLS 探针验证服务器证书。重复请求与数值伪造分别在「重复请求检查」和「消息解析」给出裁决。实验按 run_id 和房间隔离。
- FR-02　四种牌，每人九张。支持 AI、本机双窗口及同子网双人合作。
- FR-03：Node 单事件循环同步裁决；候选状态校验后替换，客户端不能提交派生数值修改权威状态。
- FR-04：复用原 v1 JSON 请求/回复 Schema、UUID 上下文、严格字段、重复键/深度/64 KiB 上限、消息序号。WebSocket 提供消息边界，取消 QUIC 流的额外四字节帧头。
- FR-06：稳定 command_id、规范化比较、原裁决缓存、冲突检测、当前快照回复、容量边界与跨世代拒绝。
- FR-10：音量、音效、缩放、速度、草稿预览、取消、保存/默认、离开确认；Web 使用 localStorage，退出不能强制关闭用户浏览器。
- FR-11：服务端脱敏 JSONL；本连接轨迹导出；无密钥/原始帧/隐藏手牌日志。

FR-05 已覆盖局域网 HTTPS/WSS 和独立证书测试。目标 QUIC 对局与 FR-12 五轮性能实验另行验收。

## 3. 架构与代码映射

`web/game` 提交意图 → `web/transport` 等待回执 → `server/transport` 接收 → `protocol` 校验 → `server/room` 串行裁决 → `server/game` 计算候选状态。提交后按玩家返回快照。每位玩家只收到自己的手牌。

[右栏播放器](../web/visualization/player.mjs)在发送成功后创建 `attempt_id`，按 `command_id` 关联回执。[事件校验](../protocol/replies.mjs)允许省略步骤，拒绝乱序、重复、跨房间或与裁决矛盾的记录。动画跳过缺失节点，超时标记“未判定”。[前端控制器](../web/game/controller.mjs)按快照更新牌桌，忽略旧版本，切换场景时清空轨迹。

## 4. Web 适配决策

**WEB-ADR-001**　默认回环 HTTP/WS，可显式配置回环 HTTPS/WSS。局域网模式单独绑定选定的 IPv4，通过 TLS 1.3、同子网检查、访问凭据和同源校验接入。详见[运行指南](../web/README.md#局域网联机)。

**WEB-ADR-002**：WebSocket 的一条文本消息承载一个 v1 JSON envelope，最大 65,536 字节；不再添加流帧长。禁止二进制业务输入和压缩。未知字段/重复键/超深嵌套拒绝，连续三次结构错误关闭连接，合法结构消息重置计数。

**WEB-ADR-003**　[Web 控制 Schema](../protocol/web-demo.schema.json)分别校验请求和回复，沿用 v1 的 Hello 与协议错误。配对与迟到回执见[接口设计](03-接口与通信协议设计.md#61-请求与回执配对)。禁止指定数值、随机源或网络目标。

```json
{"web_demo_version":1,"type":"QuickStart","command_id":"11111111-1111-4111-8111-111111111111","scenario":"normal","display_name":"旅人"}
```

QuickStart 只允许尚未入房、完成 Hello 的连接；scenario 只允许 normal/duplicate_request/forged_value，服务端自行分配 run_id、房间和 AI，再经普通准备/开始命令进入战斗。返回 `protocol_version="web-demo/1", type="ControlResult"`，payload 为 status/code，成功额外返回 bot_player_id。

```json
{"web_demo_version":1,"type":"CertificateProbe","command_id":"22222222-2222-4222-8222-222222222222","case":"untrusted"}
```

case 只允许 untrusted/hostname，不能传 host/port；同连接同一时刻只运行一个探针。返回 CertificateResult，含 run_id/event_id、case、executor=node_tls_probe、verified/blocked/code/category、duration_ms 和公共证书指纹。`blocked=true` 仅用于已确认的证书验证错误，网络错误不能算通过。

**WEB-ADR-004**　[证书探针](../server/security/tls-lab.mjs)通过[进程内双向流](https://nodejs.org/api/tls.html#tlsconnectoptions-callback)连接 Node 客户端和服务端，执行 TLS 1.3 握手。该设计避免本机 HTTPS 检查替换回环测试证书。保持 `rejectUnauthorized=true`，用两张自签名证书验证信任与名称，另设成功对照。结果只针对这次握手，不覆盖浏览器游戏链路或完整 CA 链验收。

**WEB-ADR-005**：实验隔离使用同进程不同房间/run_id 和连接上下文，不暴露本地进程管理 API。便捷 AI 重置后自动准备，真人仍需各自准备；点击 AI 局的“再来一局”将依次重置/准备/开始。普通真人局维持双方重新准备的语义。

**WEB-ADR-006**　对局驻留内存，停服即失效。设置保存在浏览器配置中。脱敏日志默认写入 `artifacts/logs`。

## 5. 实际验证记录

### 2026-12-27 同步主线后的回归

A 在 [`2663e4f`](https://github.com/kirisaaame/codex-cryp-project/commit/2663e4f73f5177eee7f251339d5c2f978d3546e4) 同步 [main@c1b6c3c](https://github.com/kirisaaame/codex-cryp-project/commit/c1b6c3cf43a0239f285cb6eb88085bacfe67985a)。同步时无冲突，文件树与 [#7](https://github.com/kirisaaame/codex-cryp-project/pull/7) 复审通过的集成版本完全相同。以下结果来自该提交的独立副本，使用 Node.js 24.15.0 和 Rust 1.100.1 GNU。

| 范围 | 本次结果 |
|---|---|
| Web | Node 124/124，浏览器端到端 23/23，四场景导出轨迹与基准一致 |
| Rust | 工作区 32/32，另跑长时用例 2/2。工作区与独立测试文件的格式检查、全目标严格 Clippy 均通过 |
| 静态 HTTPS | WSL Ubuntu 24.04 的原版用例 3/3，IPv4 和 IPv6 回环均收到项目证书。Windows 本机 Firefox 证书正反例 3/3。保留证书链和主机名校验，本机 Node 的重签限制见[排查记录](#静态-https-排查) |
| QUIC 原型 | 原型单测 11/11，Firefox 静态 S3 通过。双客户端在 `NoRooms` 下完成 42 次尝试，轨迹样例 4/4 |
| 局域网 | 同机双进程 WSS 通过。两端同步至第 2 回合，断线中止，失效邀请被拒绝，升级失败归为传输错误。实体双机仍待验收 |
| 房间工具 | B-14 单独运行 4/4，证据自测 11/11，`--s5` 两轮各 15/15，记录副本正反例 24/24。WS 对照 4/4。见 [A-12 复验步骤](progress/A-12-S5接口联调.md#复审-b-15-工具) |

原型仍用 `NoRooms`。S5 的 16 项正式验收均待执行。A 已在 [Issue #2](https://github.com/kirisaaame/codex-cryp-project/issues/2#issuecomment-8116478176) 询问 C 预计交付时间。日志保留在本机 `artifacts/a7/logs/`，提交只记录版本、结果与验收范围。

### 2026-12-27 依赖更新与双回环复测

在草稿 [#5](https://github.com/kirisaaame/codex-cryp-project/pull/5) 的 `029195a` 上，A 更新 Web 依赖并增加独立的证书诊断。最终代码与测试为 `c2cf775`。原有静态服务、证书生成器、测试和其他组员的模块均未改动。日志保存在本机 `artifacts/a-https-029195a/`。

| 范围 | 结果 |
|---|---|
| [依赖核对](10-外部依据与依赖核验.md#4-web-依赖复核) | 独立目录安装成功。全量与生产依赖审计都为 0 项告警 |
| Web | Node 124/124，Chrome 23/23，四条浏览器轨迹与基准一致 |
| A-08 预验 | 主机专用网卡、两个 Firefox 进程，连续 3 轮通过。覆盖邀请、准备、出牌、第 2 回合、断线中止和升级失败分类。仍需 A 与 D 在两台电脑上实测 |
| Rust 与传输 | Rust 1.100.1 GNU 常规 32/32、长时 2/2，格式、库及二进制和全目标严格 Clippy 通过。B-14 4/4，原型单测 11/11，Firefox S3 静态页面通过，双客户端完成 42 次尝试，QUIC 轨迹 4/4 |
| S5 | `npm run test:s5 -- --ws-reference` 通过 01、02、09、11 四项。QUIC 原型用 `NoRooms`，建房返回 `SERVER_BUSY`，符合负对照预期。尚未验收正式房间 |

#### 静态 HTTPS 排查

**2026-12-27，Windows 原版用例已在[托管环境](https://github.com/kirisaaame/codex-cryp-project/actions/runs/51983569306)通过 3/3。** A 在 `8a39876` 加入[回归工作流](../.github/workflows/windows-static-https.yml)。该提交只新增工作流，服务、证书生成器和[原版测试](../prototypes/quic-echo/static.test.mjs)与双机候选版 `c66f022` 相同。

| 环境（Node.js 24.15.0） | 证书验证 | 原版静态测试 |
|---|---|---|
| GitHub 托管 Windows Server 2025，OpenSSL 3.6.5 | 现场生成项目证书。IPv4、IPv6 都为 `OK`，两端叶证书与本次磁盘原件逐字节相同 | 3/3，另有 Node 124/124 |
| 本机 Windows 11，OpenSSL 3.0.16 | 磁盘证书有效。两条 Node 回环连接都为 `sameLeaf=false`、`sameIssuer=false`，返回 `UNABLE_TO_VERIFY_LEAF_SIGNATURE` | 0/3 |
| 此前的 WSL Ubuntu 24.04，OpenSSL 3.0.13 | 读取与 Windows 11 相同的项目证书，两个地址都为 `OK` | 3/3 |

本机 Node 在读取页面前就拒绝连接。此前实测收到的证书由 Norton Web/Mail Shield 的 Untrusted Root 签发，与服务加载的证书不同。工作流在独立 Windows 系统中验证代码，无法更改这台电脑上的重签行为。若需要本机 Node 通过，需由设备管理员核对回环 HTTPS 检查策略，再按下列命令重测。没有关闭安全软件、修改系统信任或放宽 TLS 校验。

**复测 Node**　先确认 TCP 3000 空闲。在仓库根目录逐条运行，无需另启服务。诊断失败时仍需单独执行原版测试，并分别记录退出码。若遇到 `EADDRINUSE`，等待端口释放后串行复测。

```sh
npm run quic:certs
openssl verify -CAfile local-data/certs/quic/ca.pem -verify_hostname localhost -purpose sslserver local-data/certs/quic/server.pem
npm run check:static-tls
node --test prototypes/quic-echo/static.test.mjs
```

[诊断脚本](../tests/static-https.mjs)连接 `127.0.0.1` 和 `::1`，校验名均为 `localhost`。只有 TLS 验证通过且对端证书与磁盘原件一致，才会报告 `OK`。失败时匹配字段为 `null` 表示未取得证书，不能据此推断发生了替换。

**复测浏览器**　A 在 `f551337` 增加[独立测试](../tests/static-firefox.mjs)。在具备 OpenSSL 的新副本中先执行 `npm ci` 和 `npm run lan:setup`，随后执行 `npm run test:static:firefox`。它自行启动和关闭真实静态服务，通过临时 Firefox 配置验证三项。本机 Windows 11、Firefox 142.0.1 实测 3/3。

1. 未导入项目 CA 时访问 `localhost`，必须得到 `SEC_ERROR_UNKNOWN_ISSUER`。
2. 只向临时浏览器配置导入项目 CA，核对 TLS 1.3、主机名、签发者和有效期。首页与验证页的响应正文必须与源码一致。
3. 在信任项目 CA 的前提下，把 URL 主机名改成 IPv4 或 IPv6 回环地址，两者都必须得到 `SSL_ERROR_BAD_CERT_DOMAIN`。超时不计为通过。

浏览器核对的是[连接信息](https://playwright.dev/docs/api/class-response#response-security-details)和页面内容，叶证书逐字节比对由 Node 诊断完成。浏览器结果单独报告，不能抵消本机 Node 的失败。

在干净副本中首次生成证书和复用证书各通过 3/3。本轮本机还通过 Node 124/124、Chrome 23/23、QUIC 原型单测 11/11、S3 静态页面、QUIC 轨迹 4/4、S5 的 4 项 Node 对照和一轮双进程 WSS。同机结果不能代替 A-08，日志位于本机 `artifacts/a-win-https-c66f022/`。

### 2026-12-27 A-10 候选版

代码与测试基线为 `170a4f9`，含 `6d005bd` 的投影校验和局域网断言。对照主线 `6045991`，参见[逐文件审查](progress/A-10-分支审查.md)。测试在 C 盘副本运行，使用 Node.js 24.15.0、Rust 1.100.1 GNU、Chrome 与 Firefox。日志保存在本机 `artifacts/a10-review-dd66f91/`，目录名标记审查起点。

| 覆盖范围 | 结果 |
|---|---|
| Web | `npm test` 124/124，`npm run test:e2e` 23/23，`npm run test:traces` 4/4 |
| Rust 工作区 | 常规 32/32，含协议 8、领域 9、传输 15。长时 2/2。格式检查、库与二进制及全目标严格 Clippy 均通过 |
| 双端投影 | 修复房主缺席、玩家或座位冲突、座位逆序、手牌实例重复。允许同名。重放 28 局共 5,659 次操作，成功 1,521 次、按规则拒绝 4,138 次。11,318 份投影逐份通过 Web 校验和 Rust 编码回读 |
| 同机 WSS | 入房后逐端核对准备按钮、REV 3 和 REV 4。完整脚本连续通过 3 轮，准备专项通过 5 轮，两端每轮各发一次准备。双轨迹、重播不发包、断线中止、原端口重启换证与凭据轮换通过。双房共 20 张手牌实例互异，一房断线后另一房仍可出牌。历史超时原因未定 |
| 传输原型 | B-14 4/4，原型单测 11/11，静态页面 S3 通过，双客户端原型完成 42 次尝试，轨迹 4/4 |
| [B-15](https://github.com/kirisaaame/codex-cryp-project/blob/634bb0fb5d1c0ca0c915150049b6e3835dd2b573/docs/progress/B-15-S5真实房间联调计划.md) 独立复测 | 用 B 的 `634bb0f` 对接 A 的 `46ad9a1`。三轮各通过 13/13（含 B-14 的 4 项），严格 Clippy 与格式检查通过。入队、出队、裁决和清理待正式处理器提供证据。B 的分支未合入 A。 |
| [A-12](progress/A-12-S5接口联调.md#5-a-的实测与复验) | Node 参照通过 01、02、09、11。另用真实 WebTransport 接入原型，两端均收到 HelloAck，建房收到 `SERVER_BUSY`，脚本按预期失败。正式 S5 仍待验收 |
| 静态 HTTPS | Windows 上 `node --test prototypes/quic-echo/static.test.mjs` 为 0/3，报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`。WSL 首次尝试遇到 3000 端口占用，等 Windows 的 TIME_WAIT 结束后，在 Ubuntu 24.04、Node.js 24.15.0、OpenSSL 3.0.13 下用相同源码与证书通过 3/3，保留证书链与主机名校验 |

### 2026-12-26 主线与 A 分支

- **主线**　B 的 [#1](https://github.com/kirisaaame/codex-cryp-project/pull/1)、D 的 [#3](https://github.com/kirisaaame/codex-cryp-project/pull/3) 和 C 的 [#4](https://github.com/kirisaaame/codex-cryp-project/pull/4) 已合入 `main`。下表主线列来自 #4 复审时的独立构建。实测文件树 `cf212c471d4a2a868e785a4f8fc5b364b951d3fd` 与正式合并的 [6045991](https://github.com/kirisaaame/codex-cryp-project/commit/6045991d46c12fed4bffb85a9e1447dbdf618a07) 一致。
- **A 分支**　本地 `codex/a-protocol` 从 `e5fb0c7` 同步 `6045991`，生成 `dd66f91`。A 早先接入过旧版领域模块。两处冲突保留了主线的 [parity.rs](../crates/sgl-domain/tests/parity.rs) 和 [C 的交接说明](17-C部分交接说明.md)，`.gitignore` 中保留 A 原有的一条 `/target/`。同步前后只变更上述两个冲突文件，A 的协议、局域网与 D 的双轨迹代码未变。

在 Windows x64 使用 Node.js 24.15.0、OpenSSL 3.0.16、Playwright 1.56.1、Chrome、Firefox 和 Rust 1.100.1 GNU（Zig、`rust-lld`）。复验从仓库根目录运行，离线命令需要本地依赖缓存。不同工作区使用独立的 `CARGO_TARGET_DIR`，占用 3000 端口的测试串行执行。

| 检查 | 主线 · `6045991` 对应文件树 | 本地 A · `dd66f91` |
|---|---|---|
| `npm test` | 114/114 | 123/123 |
| `npm run test:e2e` | 20/20，含 [D 的连接测试](../tests/e2e/connection.spec.mjs) | 23/23，另含[连续开局、握手拒绝与协议文件加载失败](../tests/e2e/session-integration.spec.mjs) |
| `npm run test:traces` | 4/4 | 4/4，均与[四场景基线](../tests/baseline/web-traces.json)一致 |
| `cargo test --locked --offline --workspace` | 27/27 | 31/31，含领域 9、协议 7、传输 15 |
| `cargo test --locked --offline --workspace -- --ignored` | 2/2 | 2/2，长连接与静默超时 |
| `cargo fmt --all -- --check` | 通过 | 通过 |
| `cargo clippy --locked --offline --workspace --all-targets -- -D warnings` | 通过 | 通过，原 `too_many_arguments` 报错已消除 |

### A 分支专项

| 项目 | 实测结果与限制 |
|---|---|
| A-07 连接错误 | WS/WSS 握手被拒绝时导出 `transport_error`。503 错误后可重试，协议文件加载失败不误报为传输错误。 |
| A-08 同机预验 | `npm run test:lan -- <本机私网 IPv4>` 使用主机专用网卡和两个 Firefox 进程。首轮房主点击「开始战斗」时按钮仍不可用，8 秒超时。保留原脚本和超时设置，随后连续 3 轮通过。另做 5 轮准备状态专项，两端每轮各发一次 `SetReady`，双方都看到两人就绪并成功开战。首次超时未再复现，原因未定。 |
| WSS 双轨迹与双房间 | 两人各出一张牌，同步到第 2 回合。导出只含本端操作，重播不发包、不改版本。断线中止，原端口重启后旧凭据失效、新邀请可用。另验 4 条连接和 2 个并行房间，20 张手牌实例互不重复，第一房出牌或断线不影响第二房。 |
| A-09 领域复审 | 复审 #4 时用 28 局固定输入核对 Node 与 Rust，5,659 次操作的状态、裁决和事件一致。11,318 份投影通过 Schema 与 A 的类型转换，抽测 312 份同步回执完成编码与回读。以上为复审补测，未计入常规用例。 |
| B-14 交接 | `npm run test:b14` 通过 4/4，独立测试包的严格 Clippy 和 `rustfmt --edition 2024 --check tests/b14/handoff.rs` 通过。覆盖同号回执与手牌隔离、错误实例、入房前断线和双房隔离。 |
| QUIC 原型 | 原型单测 11/11。`verify-s3.mjs --static` 通过，`verify-dual.mjs` 在 `NoRooms` 下完成 42 次尝试，`verify-traces.mjs` 的 4 份样例通过。出牌和重发使用 WS 对照。 |
| 静态 HTTPS | `node --test prototypes/quic-echo/static.test.mjs` 在 Windows 复审机为 0/3，报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`。WSL 首轮端口 3000 被占用，释放后在 Ubuntu 24.04、Node.js 24.15.0、OpenSSL 3.0.13 下串行复测 3/3 通过。使用同一份源码与项目证书，保留证书链和主机名校验。见[此前环境对照](https://github.com/kirisaaame/codex-cryp-project/issues/2#issuecomment-8089399529)。 |

### 尚未验收

- **A-08**　同机进程不能证明两台实体电脑能互访。按[同子网步骤](../web/README.md#局域网联机)补测，重点观察入房后两端的准备状态和开战按钮。若再现超时，记录双方准备请求次数、版本和按钮状态。
- **S5**　B-14 由测试程序管理座位和中止。[16 项正式房间用例](progress/A-11-S5权威房间联调验收.md)仍待接入正式处理器，S6–S10 按[实施计划](12-QUIC原型验证到最终落地过程计划.md)推进。

[双机安排](https://github.com/kirisaaame/codex-cryp-project/issues/2#issuecomment-8098378453)与 [S5 交接要求](https://github.com/kirisaaame/codex-cryp-project/issues/2#issuecomment-8116478176)分别记录在 Issue #2。本机保留 `artifacts/a-review-4-1b8a454/` 的复审报告和 `artifacts/a-sync-6045991/` 的同步后日志。两个目录均由 Git 忽略，公开反馈只附版本与脱敏结果。
