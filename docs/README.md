# SecureGameLink 交接入口

项目用合作打牌触发密码学实验，**右侧节点动画**是展示重点。玩家通过证书校验、正常出牌、重复请求、伪造数值四个场景，观察传输保护和服务端裁决分别解决什么问题。

## 当前做到哪一步

截至 2026-12-29，B 的 [#12](https://github.com/kirisaaame/ecnu-cryp-project/pull/12) 已合入 [main@2fed4e1](https://github.com/kirisaaame/ecnu-cryp-project/commit/2fed4e14ed3b1b9d90c5c1713d48cd4597d5d600)。A 同步主线后将 C 的 [#8](https://github.com/kirisaaame/ecnu-cryp-project/pull/8) 合入 `codex/a-protocol`，正式房间在本机通过 [S5 的 16 项验收](progress/A-11-S5权威房间联调验收.md#4-提交证据与复验)。[#5](https://github.com/kirisaaame/ecnu-cryp-project/pull/5) 仍为草稿，待补两台实体电脑的局域网记录。

| 版本 | 可复验的内容 |
|---|---|
| [main@2fed4e1](https://github.com/kirisaaame/ecnu-cryp-project/commit/2fed4e14ed3b1b9d90c5c1713d48cd4597d5d600) | 本机 Web 对局、连接与出牌双轨迹、S1–S3 [QUIC 传输原型](../prototypes/quic-echo/README.md)、S4 [Rust 战斗规则](17-C部分交接说明.md)、停服修复和 [B-15 测试工具](progress/B-15-S5真实房间联调计划.md)。在主线运行 `--s5` 时需指定 A 的集成目录 |
| `codex/a-protocol` · [草稿 PR #5](https://github.com/kirisaaame/ecnu-cryp-project/pull/5) | 包含主线、局域网 WSS、[Rust 回复编码](../crates/sgl-protocol/src/replies.rs)、[正式房间](../crates/sgl-room/src/lib.rs)、[S5 联调结果](progress/A-12-S5接口联调.md#9-s5-集成验收)及 [D 的正式 QUIC 页面](https://github.com/kirisaaame/ecnu-cryp-project/pull/16)。现场手册建议两端锁定 `dc670ef`。[Windows 回归](https://github.com/kirisaaame/ecnu-cryp-project/actions/runs/51985773529)已在 `4955ab7` 通过。见[证书复测与本机限制](11-Web初版适配与验证.md#静态-https-排查)。[A-10](progress/A-10-分支审查.md) 列出待合并范围 |

## 接下来做什么

1. **S6 已签收。** D 的 [#16](https://github.com/kirisaaame/ecnu-cryp-project/pull/16)、[#20](https://github.com/kirisaaame/ecnu-cryp-project/pull/20)，C 的 [#18](https://github.com/kirisaaame/ecnu-cryp-project/pull/18) 和 B 的 [#17](https://github.com/kirisaaame/ecnu-cryp-project/pull/17) 已合入 A。[`95e6c4c`](https://github.com/kirisaaame/ecnu-cryp-project/commit/95e6c4cd14500fbc2e9eebc7ce8f283e5e7f175a) [正式通过 16/16](progress/A-13-S6页面专项验收.md#14-合入后的正式验收)，可作为新任务的基线。
2. **S7 实验。** 重复请求和三个非法字段已做双端受控检查。[C 的停服修复](progress/A-13-S7实验验收.md#7-停服修复复验)通过了空房和 AI 等待检查。B 仍需兼容新旧日志并拒绝异常记录。A 按[实验标准 18 项](progress/A-13-S7实验验收.md)核对正式页面证据。
3. **A-08 双机验收。** 本机两进程 WSS 已通过，A、D 已约定现场时间，尚待两台实体电脑实测。开测前两端先核对 `dc670ef` 的完整提交号和[锁文件](https://github.com/kirisaaame/ecnu-cryp-project/issues/6)，再按[启动步骤](../web/README.md#局域网联机)及[清单](06-程序测试与验收设计.md#62-局域网验收)实测。
4. **复核 #5。** 双机证据齐备后，按 [A-10](progress/A-10-分支审查.md) 检查主线差异并评估是否转为正式 PR。
5. **复测 S5。** 在 A 分支按[房间交接](19-S5房间服务实现与交接.md)准备环境，运行[真实客户端、24 个场景和停服专项](progress/A-12-S5接口联调.md#9-s5-集成验收)。正式房间暂未进入主线。

**[#19](https://github.com/kirisaaame/ecnu-cryp-project/issues/19) 已合入页面预演。** A 已交付[混合信道加密与战术聊天室的协作流接口](20-混合信道加密与战术聊天室.md#7-协作流-v1-接口)和[正反例](../protocol/chat-v1.examples.json)。`node --test tests/chat-v1.test.mjs` 通过 13/13。D 的 [#24](https://github.com/kirisaaame/ecnu-cryp-project/pull/24) 提供[战术聊天室页面与九节点预演](progress/D-05-混合信道战术聊天室准备.md)，[复测记录](https://github.com/kirisaaame/ecnu-cryp-project/issues/19#issuecomment-8160019637)已确认同一会话内的旧回调不会清除新草稿。[C 的 #25 房间层草稿](20-混合信道加密与战术聊天室.md#8-房间层复审)在 A 的 9 项检查中 `61c4e5d` 通过 2 项，[修复后 `5cac3e8` 复跑 9/9](20-混合信道加密与战术聊天室.md#修复复验)。正式对局未开放聊天入口，双端 [TC-X05](20-混合信道加密与战术聊天室.md#6-tc-x05-验收清单) 12 项均待测。

各组员的交付内容见[四人分工](13-项目交接与四人分工.md#2-分工与下次验收)，后续阶段见[实施计划](12-QUIC原型验证到最终落地过程计划.md)。

A 的工具已可复测。按 [S6 页面预检](progress/A-13-S6页面专项验收.md#5-a-131-页面预检与记录检查)验证双窗口与 AI，按 [S7 结果检查](progress/A-13-S7实验验收.md#4-a-132-实验结果与脱敏检查)核对实验记录。按 [A-14](progress/A-14-性能采样准备.md)生成五轮采样计划。页面回归记录见 [S6 验收](progress/A-13-S6页面专项验收.md#14-合入后的正式验收)。正式实验和性能数据待验收。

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
| 战术聊天室如何实现 | [信道和身份核验](20-混合信道加密与战术聊天室.md#2-连接与身份核验) · [九个节点](20-混合信道加密与战术聊天室.md#4-右侧节点动画) · [四人交付顺序](20-混合信道加密与战术聊天室.md#5-分工和交付顺序) · [TC-X05](20-混合信道加密与战术聊天室.md#6-tc-x05-验收清单) |
| 如何验收、查证据 | [测试设计](06-程序测试与验收设计.md) · [需求追踪](09-需求追踪与变更管理.md) · [分支回归记录](11-Web初版适配与验证.md#5-实际验证记录) · [QUIC 记录索引](progress/A-12-S5接口联调.md#4-复验入口) |
| 技术依据和记录格式 | [外部依据](10-外部依据与依赖核验.md) · [Rust 选型](progress/A-03-复审与选型.md) · [实验模板](templates/实验与测试记录模板.md) · [性能模板](templates/性能记录模板.md) |
