# SecureGameLink 交接入口

项目用合作打牌触发密码学实验，**右侧节点动画**是展示重点。玩家通过证书校验、正常出牌、重复请求、伪造数值四个场景，观察传输保护和服务端裁决分别解决什么问题。

## 当前做到哪一步

`codex/a-protocol` 的回归基线为 [f06c4f7](https://github.com/kirisaaame/codex-cryp-project/commit/f06c4f7103c0b287a4fe8ad8a59dd711cac59d2e)。B 的 [#1](https://github.com/kirisaaame/codex-cryp-project/pull/1) 已合入 `main`，A 已同步 [c4f1da8](https://github.com/kirisaaame/codex-cryp-project/commit/c4f1da83e851b6ee8b139ab8ede060d3f6fe59c3)。C 的 [#4](https://github.com/kirisaaame/codex-cryp-project/pull/4) 和 D 的 [#3](https://github.com/kirisaaame/codex-cryp-project/pull/3) 仍开放。先用 `git status -sb`、`git log -3 --oneline` 核对本地版本，再看[回归记录](11-Web初版适配与验证.md#5-实际验证记录)和 [Issue #2](https://github.com/kirisaaame/codex-cryp-project/issues/2)。

| 入口 | 已验证 | 尚待完成 |
|---|---|---|
| [本机游戏](../README.md) | Node.js + HTTP/WS，AI 和双窗口对局、连接摘要和出牌轨迹、重播与原样重发 | 保留四场景作为 QUIC 页面回归对照 |
| [局域网游戏](../web/README.md#局域网联机) | HTTPS/WSS，同机双进程通过私网网卡验证出牌、同步、断线中止和双房间隔离 | 同一子网两台实体电脑验收。本期不做互联网联机 |
| [QUIC 原型](../prototypes/quic-echo/README.md) | Firefox 直连 Rust，完成 S1–S3 传输验证。A-04 补齐 Rust 回复编码，A-05 统一跨端字段、错误码与样例，A-06 明确[联调接口](15-B模块S3阶段交接文档.md) | 原型仍用 `NoRooms`。S4 领域测试已通过，S5 需验证真实房间，再接 S6 页面和 S7 实验 |

## 接下来做什么

1. A 在本分支根目录运行 `npm run test:b14`，可直接复验连接身份、回执、断线和双房隔离。当前 4/4 通过。测试驱动代管座位和中止，正式房间尚待接入。
2. C 已在 `08f6332` 修复 Clippy。A 的临时对照通过，但当前分支仍含 `b16e40c` 的旧测试。待 C [基于新主线整理 #4](https://github.com/kirisaaame/codex-cryp-project/issues/2#issuecomment-8095040536) 后，A 再复核差异和全目标检查。详见[四人分工](13-项目交接与四人分工.md)。
3. A 组织[两台实体电脑的局域网验收](06-程序测试与验收设计.md#62-局域网验收)。B、C 同时准备正式房间入口和测试客户端，按[S5 联调验收用例](progress/A-11-S5权威房间联调验收.md)执行。S5 通过后再联调 D 的 QUIC 页面，后续按[实施计划](12-QUIC原型验证到最终落地过程计划.md)推进。

## 容易漏掉的细节

- 本机 WS 是明文。证书实验来自独立 Node TLS 探针。右栏的 X25519、HKDF 和 AES-GCM 是教学示意，实际协商值以对应会话记录为准。
- 重播只读轨迹。重发沿用原编号和内容，生成新的尝试编号。重复裁决不得再次高亮规则结算或状态提交。
- 连接身份决定发给谁，房间按玩家生成快照。不能用 IP 或单独的 `command_id` 区分两位玩家。
- 局域网邀请文件、私钥和原始帧留在本机。提交复现记录前先脱敏。

## 按需查阅

| 问题 | 入口 |
|---|---|
| 为什么做、怎样部署 | [需求](../SecureGameLink_需求分析.md) · [架构](01-总体架构设计.md) · [交接分工](13-项目交接与四人分工.md) |
| 如何改规则、协议和动画 | [领域设计](02-领域模型与战斗详细设计.md) · [C 的固定数据](17-C部分交接说明.md) · [接口协议](03-接口与通信协议设计.md) · [安全实验](04-安全实验与教学事件设计.md) · [交互](05-客户端交互与设置设计.md) |
| 如何验收、查证据 | [测试设计](06-程序测试与验收设计.md) · [需求追踪](09-需求追踪与变更管理.md) · [本轮验证](11-Web初版适配与验证.md#5-实际验证记录) · [QUIC 记录索引](15-B模块S3阶段交接文档.md#4-复验入口) |
| 技术依据和记录格式 | [外部依据](10-外部依据与依赖核验.md) · [Rust 选型](progress/A-03-复审与选型.md) · [实验模板](templates/实验与测试记录模板.md) · [性能模板](templates/性能记录模板.md) |
