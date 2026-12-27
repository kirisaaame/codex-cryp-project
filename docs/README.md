# SecureGameLink 交接入口

项目用合作打牌触发密码学实验，**右侧节点动画**是展示重点。玩家通过证书校验、正常出牌、重复请求、伪造数值四个场景，观察传输保护和服务端裁决分别解决什么问题。

## 当前做到哪一步

截至 2026-12-27，B 的 [#1](https://github.com/kirisaaame/codex-cryp-project/pull/1)、D 的 [#3](https://github.com/kirisaaame/codex-cryp-project/pull/3) 和 C 的 [#4](https://github.com/kirisaaame/codex-cryp-project/pull/4) 均已合入 `main`。A 已在本地同步主线。各版本的测试范围及限制见[回归记录](11-Web初版适配与验证.md#5-实际验证记录)。

| 版本 | 可复验的内容 |
|---|---|
| `main` · [6045991](https://github.com/kirisaaame/codex-cryp-project/commit/6045991d46c12fed4bffb85a9e1447dbdf618a07) | 本机 Web 对局、连接与出牌双轨迹、S1–S3 [QUIC 传输原型](../prototypes/quic-echo/README.md)和 S4 [Rust 战斗规则](17-C部分交接说明.md) |
| `codex/a-protocol` · [草稿 PR #5](https://github.com/kirisaaame/codex-cryp-project/pull/5) | 包含主线、局域网 WSS、[Rust 回复编码](../crates/sgl-protocol/src/replies.rs)及 B-14、S5 测试入口。双机候选版为 `c66f022`。[Windows 回归](https://github.com/kirisaaame/codex-cryp-project/actions/runs/51985773529)已在 `4955ab7` 通过。见[证书复测与本机限制](11-Web初版适配与验证.md#静态-https-排查)。[A-10](progress/A-10-分支审查.md) 列出待合并范围 |

## 接下来做什么

1. **复审 B 的 [PR #7](https://github.com/kirisaaame/codex-cryp-project/pull/7)。** A 已[请求修改](https://github.com/kirisaaame/codex-cryp-project/pull/7#pullrequestreview-6516237080)。等 B 补齐 S5 证据校验和反例测试、修正双机版本指引后，按 [A-12 复验清单](progress/A-12-S5接口联调.md#复审-b-15-工具)核对新提交。
2. **A-08 双机验收。** [D 已回复](https://github.com/kirisaaame/codex-cryp-project/issues/2#issuecomment-8098718832)，15:00 无法参加。若到校验收，首选 12 月 27 日北京时间 20:00–20:40，待双方确认网络和时间。两台实体电脑先核对 `c66f022` 和[锁文件](https://github.com/kirisaaame/codex-cryp-project/issues/6)，再按[启动步骤](../web/README.md#局域网联机)及[清单](06-程序测试与验收设计.md#62-局域网验收)实测。
3. **S5 正式房间。** C 已在 `codex/c-s5-room` 交付 [`crates/sgl-room`](../crates/sgl-room/src/lib.rs)，构造、队列满载、清理期限与观测点见[房间服务交接](19-S5房间服务实现与交接.md)。[A-12 联调脚本](progress/A-12-S5接口联调.md#5-a-的实测与复验)此前已通过 4 项 Node 对照。QUIC 原型用 `NoRooms`，[B-14](progress/B-14-连接身份回执与断线交接.md) 由测试程序代管座位和中止。待 B 按 `Sink` 契约接入客户端后，再执行 [16 项验收](progress/A-11-S5权威房间联调验收.md)。

各组员的交付内容见[四人分工](13-项目交接与四人分工.md#2-分工与下次验收)，后续阶段见[实施计划](12-QUIC原型验证到最终落地过程计划.md)。

## 容易漏掉的细节

- 本机 WS 是明文。证书实验来自独立 Node TLS 探针。右栏的 X25519、HKDF 和 AES-GCM 是教学示意，实际协商值以对应会话记录为准。
- 重播只读轨迹。重发沿用原编号和内容，生成新的尝试编号。重复裁决不得再次高亮规则结算或状态提交。
- 连接身份决定发给谁，房间按玩家生成快照。不能用 IP 或单独的 `command_id` 区分两位玩家。
- 局域网邀请文件、私钥和原始帧留在本机。提交复现记录前先脱敏。

## 按需查阅

当前分工与实施计划以 13、12 和 A 的进度记录为准。07、08、14–16、18 和 2026-12-23 的 PDF 保留作历史资料。

| 问题 | 入口 |
|---|---|
| 为什么做、怎样部署 | [需求](../SecureGameLink_需求分析.md) · [架构](01-总体架构设计.md) · [交接分工](13-项目交接与四人分工.md) |
| 如何改规则、协议和动画 | [领域设计](02-领域模型与战斗详细设计.md) · [C 的固定数据](17-C部分交接说明.md) · [房间服务](19-S5房间服务实现与交接.md) · [接口协议](03-接口与通信协议设计.md) · [安全实验](04-安全实验与教学事件设计.md) · [交互](05-客户端交互与设置设计.md) |
| 如何验收、查证据 | [测试设计](06-程序测试与验收设计.md) · [需求追踪](09-需求追踪与变更管理.md) · [分支回归记录](11-Web初版适配与验证.md#5-实际验证记录) · [QUIC 记录索引](progress/A-12-S5接口联调.md#4-复验入口) |
| 技术依据和记录格式 | [外部依据](10-外部依据与依赖核验.md) · [Rust 选型](progress/A-03-复审与选型.md) · [实验模板](templates/实验与测试记录模板.md) · [性能模板](templates/性能记录模板.md) |
