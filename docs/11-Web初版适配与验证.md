# Web 初版适配与验证记录

Web 0.1.0，2026-12-21 更新目录与回归结果。

## 1. 实现目标与边界

Web 初版用右侧节点动画讲解服务器身份验证、消息保护与业务校验。玩家通过证书实验和出牌触发流程，用回执和牌桌变化核对结果。第 01 至 10 章保留原桌面设计，本章记录浏览器中可复现的行为。

实际技术：原生 HTML/CSS/ES Modules、Node.js 22+、ws 8.22.0、Ajv 8.20.0、Playwright 1.56.1。版本由 package-lock.json 固定。无前端构建步骤、无数据库、无第三方运行时资源请求。

## 2. 已完成范围

- FR-01/08/09　左侧选场景，右侧播放节点动画，中央显示牌局。窄屏可展开侧栏。点击节点查看执行方与说明，暂停、调速和重播只影响播放。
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

[右栏播放器](../web/visualization/player.mjs)按 `command_id` 关联操作与回执，每次发送另记 `attempt_id`。「服务器证书验证」取自独立探针，「链路加密原理」为教学示意。缺少事件的检查不会标为通过。[前端控制器](../web/game/controller.mjs)按快照更新牌桌，忽略旧版本，切换场景时清空轨迹。

## 4. Web 适配决策

**WEB-ADR-001**：HTTP(S)+WebSocket 代替原生 QUIC。默认回环 WS 方便直接运行，顶栏常显未加密。HTTPS/WSS 需要本机证书显式受信，不提供跳过验证；内部 AEAD/HKDF/X25519 不作为可采集逐步结果。

**WEB-ADR-002**：WebSocket 的一条文本消息承载一个 v1 JSON envelope，最大 65,536 字节；不再添加流帧长。禁止二进制业务输入和压缩。未知字段/重复键/超深嵌套拒绝，连续三次结构错误关闭连接，合法结构消息重置计数。

**WEB-ADR-003**：新增独立 `web-demo/1` 便捷控制，不修改原 v1 的 type 枚举。控制不能设置 HP、伤害、随机源或任意网络目标：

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

2026-12-21 在 Windows、Node.js 24.15.0 和本机 Chrome 上复测，`OPENSSL_PATH` 指向 Git 随附的 OpenSSL。运行步骤见 [Web 指南](../web/README.md)。

| 命令 | 结果 | 主要覆盖 |
|---|---|---|
| `npm test` | 20/20 | 27 个合同样例、战斗规则、幂等、隐私、断线、TLS 探针及模块资源访问边界 |
| `npm run test:e2e` | 8/8 | AI 通关与重开、双窗口、三类实验、偏好设置、移动端及重播不重发 |

## 6. 后续实施顺序

按[第 12 章](12-QUIC原型验证到最终落地过程计划.md)分别核验 Rust 原型和 Node.js 候选端点。现有 WS/WSS 回归只覆盖 Web 初版。握手回放、战术协作和正式性能数据仍待完成。
