# Web 初版适配与验证记录

Web 0.1.0 · 本机与局域网集成记录

## 1. 实现目标与边界

联机对局用于触发密码学教学。右侧节点按回执显示裁决，独立 TLS 探针演示服务器证书校验，链路加密主题讲解算法过程。

实际技术：原生 HTML/CSS/ES Modules、Node.js 22+、ws 8.22.0、Ajv 8.20.0、Playwright 1.56.1。版本由 package-lock.json 固定。无前端构建步骤、无数据库、无第三方运行时资源请求。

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

### 同步主线和 B-14 后的回归

2026-12-26，A 分支从 `480e2ff` 同步 `main` 的 [c4f1da8](https://github.com/kirisaaame/codex-cryp-project/commit/c4f1da83e851b6ee8b139ab8ede060d3f6fe59c3)，合并提交 [247d6f7](https://github.com/kirisaaame/codex-cryp-project/commit/247d6f7d5a445141a32803c67e3a7477983991b8)。本轮测试基线为 [f06c4f7](https://github.com/kirisaaame/codex-cryp-project/commit/f06c4f7103c0b287a4fe8ad8a59dd711cac59d2e)。B-14 文件与主线一致，A 新增测试命令并修正两处测试稳定性问题。应用、协议及 Rust 模块与 `480e2ff` 一致。

Windows x64，Node.js 24.15.0、OpenSSL 3.0.16、Playwright 1.56.1、Rust 1.100.1（GNU，使用项目已有的 Zig 工具和 `rust-lld`）。依赖按锁文件从本地缓存安装。浏览器测试使用 Chrome 和 Firefox。下列命令从仓库根目录运行。

| 检查 | 结果 | 核对内容 |
|---|---|---|
| `npm test` | 123/123 | 本机健康检查、协议、领域规则、固定数据、连接和局域网访问控制 |
| `npm run test:e2e` | 23/23 | 含连续开局、握手收到 503 后导出 `transport_error` 并重试开局、协议文件加载失败不误报传输错误 |
| `npm run test:traces` | 4/4 | 四个场景均与[导出基线](../tests/baseline/web-traces.json)一致 |
| `npm run test:lan -- <本机私网 IPv4>` | 同机通过 | 无网关的主机专用网卡，双 Firefox 进程经 WSS 入房、出牌、同步至第 2 回合，核对邀请、断线及握手拒绝时的导出。两台实体电脑仍待验收 |
| `npm run test:b14` | 4/4 | [独立测试包](../tests/b14/run.mjs)的严格 Clippy 通过。真实回环 WebTransport 验证同号回执和手牌隔离、错误实例、入房前断线回滚、两个房间互不影响 |
| `cargo test --locked --offline --workspace` | 31/31 | 领域 9、协议 7、传输 15。B-14 单独计数 |
| `cargo test --locked --offline --workspace -- --ignored` | 2/2 | 长连接与静默超时 |
| `cargo fmt --all -- --check`、`rustfmt --edition 2024 --check tests/b14/handoff.rs` | 通过 | 同时检查工作区和独立的 B-14 测试源文件 |
| `cargo clippy --locked --offline --workspace --lib --bins -- -D warnings` | 通过 | 工作区库与可执行程序 |
| `cargo clippy --locked --offline --workspace --all-targets -- -D warnings` | 1 处未通过 | A 仍保留 C 的 `b16e40c`，[`parity.rs:79`](../crates/sgl-domain/tests/parity.rs#L79) 的测试辅助函数有 8 个参数，上限为 7 |

**复测说明**

- 首轮模拟拒绝握手时，测试服务收到 `ECONNRESET`，导致导出检查中断。[测试辅助程序](../tests/e2e/socket-failure.mjs)现在只接受 503 响应写完后的连接重置，并检查响应已写完。握手专项连续 10 次通过，完整浏览器和 WSS 回归通过。
- 本机健康检查曾因系统分配到 Fetch 禁用的临时端口报 `bad port`。[局域网测试](../tests/lan.test.mjs)改用 Node HTTP 客户端读取本测试启动的回环服务，同时核对 200 和 `mode=local`。专项连续 10 轮、Node 全套连续 3 轮通过。
- 在 `247d6f7` 的独立副本仅换入 [C 的 `08f6332`](https://github.com/kirisaaame/codex-cryp-project/commit/08f633293d19a8fba6d43fe85d352719cb9baf96) 中的 `parity.rs`，工作区全目标严格检查和领域测试 9/9 通过。这份对照没有写入 A 分支。待 C 整理 #4 后再复验。
- [B-14](progress/B-14-连接身份回执与断线交接.md) 仍由测试驱动代管房间。S5 的业务去重、队列压力、真实中止与回收按[S5 联调验收用例](progress/A-11-S5权威房间联调验收.md)另验。下方的静态 HTTPS 和 QUIC 原型结果保留原测试版本。

### 早期集成记录

2026-12-26，A 分支 [6c52a79](https://github.com/kirisaaame/codex-cryp-project/commit/6c52a791ab2d5c62c404b57529ce4043f62193e3)。本轮整合 B `bd6501f`、C `b16e40c` 和 D `0642de3`。Windows 使用 Node.js 24.15.0、OpenSSL 3.0.16、Playwright 1.56.1、Rust 1.100.1。Chrome 用于本机回归，Firefox 用于局域网和 QUIC 原型。

| 检查 | 结果 | 范围 |
|---|---|---|
| `npm test` | 123/123 | 规则、固定数据、协议、回执、连接事件与局域网访问控制 |
| `npm run test:e2e` | 21/21 | 原有 14 项、D 的 6 项连接测试及 A 的[连续开局联调](../tests/e2e/session-integration.spec.mjs)。首次 Hello 未收到回复时再次开局，导出只含新连接的一组开始、就绪事件 |
| `npm run test:traces` | 4/4 | [四个场景、五条轨迹](../tests/baseline/web-traces.json)与基线一致 |
| `npm run test:lan -- <IPv4>` | 同机通过 | 无网关的主机专用网卡，两个 Firefox 进程经 WSS 入房，双方连接标签正确，各出一张牌后同步至第 2 回合。错误邀请和缺失凭据被拒绝，断线后对局中止 |
| `cargo test --locked --offline --workspace` 及追加 `-- --ignored` 的长时测试 | 31 + 2 通过 | 领域 9 项、协议 7 项、传输 15 项，另测长连接和静默超时 |
| `cargo fmt --all -- --check`、`cargo clippy --locked --offline --workspace --lib --bins -- -D warnings` | 通过 | 严格检查覆盖库和可执行程序 |
| `cargo clippy --locked --offline --workspace --all-targets -- -D warnings` | 1 处未通过 | [C 的测试辅助函数](https://github.com/kirisaaame/codex-cryp-project/issues/2#issuecomment-8089499031)有 8 个参数，超过默认上限 7。A 原版 `ced62af` 通过，C 原版可独立复现 |
| `npm run quic:certs` 后运行 `node --test prototypes/quic-echo/static.test.mjs` | Ubuntu 3/3 | WSL Ubuntu 24.04、Node.js 24.15.0、OpenSSL 3.0.13，开启证书校验。Windows 复审机曾因安全软件重新签发证书报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`，见[补测记录](https://github.com/kirisaaame/codex-cryp-project/issues/2#issuecomment-8089399529) |
| [原型脚本](../prototypes/quic-echo/README.md) | 通过 | `verify-s3.mjs --static`、`verify-traces.mjs` 的 4 份样例、`verify-dual.mjs` 的 42 次尝试。双客户端使用 `NoRooms`，正常和重复出牌来自 WS 对照 |

同机另测两个并行房间。四条 WSS 连接的 20 张手牌实例各不相同。第一间出牌和断线后，第二间版本与手牌不变，仍能出牌。原端口重启后证书与凭据均轮换，使用新证书和旧凭据被拒绝，新邀请可用。两台实体电脑的[同子网验收](../web/README.md#局域网联机)仍待完成。
