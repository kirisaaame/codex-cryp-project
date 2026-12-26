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

A 分支 [7ca3170](https://github.com/kirisaaame/codex-cryp-project/commit/7ca3170824af166d89fa1106777c539bf43da66d)，Windows，Node.js 24.15.0，OpenSSL 3.0.16，Playwright 1.56.1，Rust 1.100.1。Chrome 用于本机回归，Firefox 用于局域网和 QUIC 原型。

| 检查 | 结果 | 范围 |
|---|---|---|
| `npm test` | 123/123 | 规则、协议、投影、回执时序、连接事件和局域网访问控制 |
| `npm run test:e2e` | 14/14 | 本机对局、教学实验、回放、移动布局与设置 |
| `npm run test:traces` | 4/4 | [四个场景、五条轨迹](../tests/baseline/web-traces.json)与基线一致 |
| `npm run test:lan -- <IPv4>` | 同机通过 | 两个 Firefox 进程通过 WSS 入房、出牌并同步至第 2 回合。错误邀请和缺失凭据均被拒绝，断线后对局中止 |
| `cargo test --locked --workspace` 及追加 `-- --ignored` 的长时测试 | 22 + 2 通过 | Rust 编码、双视角快照、Web 控制与游戏回执穿插、连接回收。格式和 Clippy 检查通过 |
| [原型脚本](../prototypes/quic-echo/README.md) | 通过 | `verify-s3.mjs --static`、`verify-traces.mjs` 的 4 份样例、`verify-dual.mjs` 的 42 次尝试。双客户端使用模拟处理器，正常和重复出牌样例来自 WS |
| `node --test prototypes/quic-echo/static.test.mjs` | 0/3，待复测 | 本机 Node HTTPS 证书链验证报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`。Firefox 直连的通过结果不能覆盖这 3 项 |

同机双房间补测通过。两进程共四条 WSS 连接，20 张手牌实例各不相同。第一间出牌和断线后，第二间版本与手牌不变，仍可出牌。两台物理电脑的同子网联机尚待组员[按步骤复验](../web/README.md#局域网联机)。QUIC 牌局按[实施计划](12-QUIC原型验证到最终落地过程计划.md)单独验收。
