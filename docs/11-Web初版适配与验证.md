# Web 初版适配与验证记录

Web 0.1.0，2026-12-23 更新控制协议和回归基线。

## 1. 实现目标与边界

Web 初版用右侧节点动画讲解服务器身份验证、消息保护与业务校验。玩家通过证书实验和出牌触发流程，用回执和牌桌变化核对结果。第 01 至 10 章保留原桌面设计，本章记录浏览器中可复现的行为。

实际技术：原生 HTML/CSS/ES Modules、Node.js 22+、ws 8.22.0、Ajv 8.20.0、Playwright 1.56.1。版本由 package-lock.json 固定。无前端构建步骤、无数据库、无第三方运行时资源请求。

## 2. 已完成范围

- FR-01/08/09　左侧选场景，右侧播放节点动画，中央显示牌局。窄屏可展开侧栏。点击节点查看执行方与说明，暂停、调速和重播只影响播放。
- FR-07　证书实验使用独立回环 TLS 端点。重复请求和数值伪造分别在「重复请求检查」和「消息解析」显示处理结果。实验按 run_id 和房间隔离，共用 Node 进程。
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

**WEB-ADR-003**　[Web 控制 Schema](../protocol/web-demo.schema.json)分别校验请求和回复，沿用 v1 的 Hello 与协议错误。配对与迟到回执见[接口设计](03-接口与通信协议设计.md#61-请求与回执配对)。禁止指定数值、随机源或网络目标。

```json
{"web_demo_version":1,"type":"QuickStart","command_id":"11111111-1111-4111-8111-111111111111","scenario":"normal","display_name":"旅人"}
```

QuickStart 只允许尚未入房、完成 Hello 的连接；scenario 只允许 normal/duplicate_request/forged_value，服务端自行分配 run_id、房间和 AI，再经普通准备/开始命令进入战斗。返回 `protocol_version="web-demo/1", type="ControlResult"`，payload 为 status/code，成功额外返回 bot_player_id。

```json
{"web_demo_version":1,"type":"CertificateProbe","command_id":"22222222-2222-4222-8222-222222222222","case":"untrusted"}
```

case 只允许 untrusted/hostname，不能传 host/port；同连接同一时刻只运行一个探针。返回 CertificateResult，含 run_id/event_id、case、executor=node_tls_probe、verified/blocked/code/category、duration_ms 和公共证书指纹。`blocked=true` 仅用于已确认的证书验证错误，网络错误不能算通过。

**WEB-ADR-004**：证书验证由真正 Node TLS 客户端执行，证书夹具是两个自签端点（正常名称/错误名称）；名称错误子场景显式信任该测试证书后仍验证 localhost。自动测试另有显式信任正常证书的成功对照。它没有验证浏览器的 WS 链路，也不替代原设计完整 CA 链配置验收。

**WEB-ADR-005**：实验隔离使用同进程不同房间/run_id 和连接上下文，不暴露本地进程管理 API。便捷 AI 重置后自动准备，真人仍需各自准备；点击 AI 局的“再来一局”将依次重置/准备/开始。普通真人局维持双方重新准备的语义。

**WEB-ADR-006**：数据留存仍以内存对局为主；设置使用浏览器 localStorage，日志每次启动生成一个新文件。原桌面日志轮转、持久证据归档及跨平台打包尚未实现。

## 5. 实际验证记录

2026-12-23 在 Windows、Node.js 24.15.0、npm 12.2.3、Chrome 159.0.8154.113、Git OpenSSL 1.1.1s 下复测。按 [Web 指南](../web/README.md)设置 `OPENSSL_PATH`，使用本机 HTTP/WS。改动前基线为 `38c1ef3`。

| 检查项 | 改动前 | A 分支复测 | 核对内容 |
|---|---|---|---|
| `npm test` | 20/20 | 29/29 | 既有用例及 [9 项协议检查](../tests/protocol.test.mjs)，含 17 个请求和 10 个回复样例 |
| `npm run test:e2e` | 8/8 | 8/8 | AI、双窗口、三类实验、设置、移动端与回放 |
| `npm run test:traces` | [4 个场景、5 条轨迹](../tests/baseline/web-traces.json) | 4/4 一致 | 正常出牌、证书不受信任、首次与重复出牌、伪造伤害 |

[采集脚本](../tests/capture-traces.mjs)在临时端口启动真实 Web 服务，读取页面导出和版本差。只保留节点、来源、结果、代码和场景内关联编号。新采集结果写入 `artifacts/traces/web-traces.json`，不覆盖基线。

## 6. 后续实施顺序

按[第 12 章](12-QUIC原型验证到最终落地过程计划.md)分别核验 Rust 原型和 Node.js 候选端点。现有 WS/WSS 回归只覆盖 Web 初版。握手回放、战术协作和正式性能数据仍待完成。
