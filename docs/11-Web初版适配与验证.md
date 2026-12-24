# Web 初版适配与验证记录

Web 0.1.0，2026-12-24 更新教学内容、节点校验和回归结果。

## 1. 实现目标与边界

Web 初版用右侧节点动画讲解服务器身份验证、消息保护与业务校验。玩家通过证书实验和出牌触发流程，用回执和牌桌变化核对结果。第 01 至 10 章保留原桌面设计，本章记录浏览器中可复现的行为。

实际技术：原生 HTML/CSS/ES Modules、Node.js 22+、ws 8.22.0、Ajv 8.20.0、Playwright 1.56.1。版本由 package-lock.json 固定。无前端构建步骤、无数据库、无第三方运行时资源请求。

## 2. 已完成范围

- FR-01/08/09　左侧选场景，中央显示牌局，右侧播放节点动画。点击节点查看执行方和结果，点击「链路加密原理」切换[四个主题](04-安全实验与教学事件设计.md#11-玩家从右栏学到什么)。暂停、调速和重播只影响播放。窄屏可展开侧栏。
- FR-07　独立 TLS 探针验证服务器证书。重复请求与数值伪造分别在「重复请求检查」和「消息解析」给出裁决。实验按 run_id 和房间隔离。
- FR-02：四种卡牌、9 张牌/人、双人合作、敌方回合、胜负、重新开始；支持两个真实浏览器窗口，以及服务端 AI 便捷入口。
- FR-03：Node 单事件循环同步裁决；候选状态校验后替换，客户端不能提交派生数值修改权威状态。
- FR-04：复用原 v1 JSON 请求/回复 Schema、UUID 上下文、严格字段、重复键/深度/64 KiB 上限、消息序号。WebSocket 提供消息边界，取消 QUIC 流的额外四字节帧头。
- FR-06：稳定 command_id、规范化比较、原裁决缓存、冲突检测、当前快照回复、容量边界与跨世代拒绝。
- FR-10：音量、音效、缩放、速度、草稿预览、取消、保存/默认、离开确认；Web 使用 localStorage，退出不能强制关闭用户浏览器。
- FR-11：服务端脱敏 JSONL；本连接轨迹导出；无密钥/原始帧/隐藏手牌日志。

FR-05 仅部分实现：真实 TLS 证书失败探针和可选 HTTPS/WSS 可用；默认 HTTP/WS 未加密，未实现原生 QUIC 与目标套件/组核验。FR-12 正式五轮性能实验尚未执行。

## 3. 架构与代码映射

`web/game` 提交意图 → `web/transport` 等待回执 → `server/transport` 接收 → `protocol` 校验 → `server/room` 串行裁决 → `server/game` 计算候选状态。提交后按玩家返回快照。每位玩家只收到自己的手牌。

[右栏播放器](../web/visualization/player.mjs)在发送成功后创建 `attempt_id`，按 `command_id` 关联回执。[事件校验](../protocol/replies.mjs)允许省略步骤，拒绝乱序、重复、跨房间或与裁决矛盾的记录。动画跳过缺失节点，超时标记“未判定”。[前端控制器](../web/game/controller.mjs)按快照更新牌桌，忽略旧版本，切换场景时清空轨迹。

## 4. Web 适配决策

**WEB-ADR-001**　默认本机 HTTP/WS，顶栏标明“明文”。启用 HTTPS/WSS 需要浏览器信任本机证书。教学节点展示算法原理，协商参数的观测范围见[运行指南](../web/README.md#传输边界与可选-httpswss)。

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

**WEB-ADR-006**：数据留存仍以内存对局为主；设置使用浏览器 localStorage，日志每次启动生成一个新文件。原桌面日志轮转、持久证据归档及跨平台打包尚未实现。

## 5. 实际验证记录

2026-12-24 在 Windows、Node.js 24.15.0、npm 12.2.3、Chrome 159.0.8154.113 和 Git OpenSSL 1.1.1s 下复测。游戏使用本机 HTTP/WS，[证书探针独立运行](../web/README.md#传输边界与可选-httpswss)。

| 检查项 | 12 月 23 日记录（`c003bbc`） | A、C 联调复测 | 验证重点 |
|---|---|---|---|
| `npm test` | 29/29 | 69/69 | 领域、固定数据、房间、协议、网络及 [8 项跨分支检查](../tests/session-compat.test.mjs) |
| `npm run test:e2e` | 8/8 | 13/13 | 逐节点查看说明，对比回执、动画与导出，核对重播和重发 |
| `npm run test:traces` | 4/4 | 4/4 一致 | [四个场景、五条轨迹](../tests/baseline/web-traces.json)，涵盖正常、证书、首次与重复出牌、伪造伤害 |

本机首次重跑旧版时，回环测试证书遭替换，Node 和浏览器分别通过 28/29、7/8，证书轨迹与基线不符。改用进程内双向流后，三组 TLS 对照均符合预期。

[采集脚本](../tests/capture-traces.mjs)在临时端口启动真实 Web 服务，读取页面导出和版本差。只保留节点、来源、结果、代码和场景内关联编号。新采集结果写入 `artifacts/traces/web-traces.json`，不覆盖基线。

## 6. 后续实施顺序

按[第三阶段复审](progress/A-03-复审与选型.md)对齐会话和裁决事件，之后接入 Rust 房间与连接动画。当前 Web 游戏回归只覆盖 WS/WSS。
