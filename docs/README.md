# SecureGameLink 交接入口

项目用合作打牌触发密码学实验，**右侧节点动画**是展示重点。玩家通过证书校验、正常出牌、重复请求、伪造数值四个场景，观察传输保护和服务端裁决分别解决什么问题。

## 当前做到哪一步

**[#5](https://github.com/kirisaaame/ecnu-cryp-project/pull/5) 仍是草稿，待 A、D 完成实体双机验收、#14 切换复测和 #19 正式页面验收。** 2026-12-29，[#26](https://github.com/kirisaaame/ecnu-cryp-project/pull/26) 已将 [#6](https://github.com/kirisaaame/ecnu-cryp-project/issues/6) 的依赖更新单独合入主线。其余改动和复测结果见 [A-10](progress/A-10-分支审查.md)。

| 版本 | 可复验的内容 |
|---|---|
| [main@b3192db](https://github.com/kirisaaame/ecnu-cryp-project/commit/b3192db7c3e9811989ebedf591640418dc9d8f14) | Web 对局、双轨迹、[QUIC 原型](../prototypes/quic-echo/README.md)、[Rust 战斗规则](17-C部分交接说明.md)、停服修复和 [B-15 工具](progress/B-15-S5真实房间联调计划.md)。依赖为 ws 8.23.4、fast-uri 3.1.9 |
| `codex/a-protocol` | 含主线和局域网 WSS。[S5 房间](progress/A-12-S5接口联调.md#9-s5-集成验收)在本机通过 16/16，[S6 页面](progress/A-13-S6页面专项验收.md#14-合入后的正式验收)在 `95e6c4c` 签收 16/16。复测正式房间请用[这份交接说明](19-S5房间服务实现与交接.md) |

## 接下来做什么

1. **双机验收。** A 已用现场网卡完成同机两进程预检。两台实体电脑都检出 [dc670ef](https://github.com/kirisaaame/ecnu-cryp-project/commit/dc670ef17cf255b390f23bd77bfae03498641587)，比对[锁文件](https://github.com/kirisaaame/ecnu-cryp-project/issues/6)，按[启动步骤](../web/README.md#局域网联机)和[清单](06-程序测试与验收设计.md#62-局域网验收)测试。把脱敏结果写入 [#2](https://github.com/kirisaaame/ecnu-cryp-project/issues/2)，再复核 #5。
2. **S7 实验。** [#21](https://github.com/kirisaaame/ecnu-cryp-project/pull/21) 的新旧日志兼容与 [#23](https://github.com/kirisaaame/ecnu-cryp-project/pull/23) 的单次停服已合入 A，见[复测记录](progress/A-13-S7实验验收.md#9-正式复审)。[#33](https://github.com/kirisaaame/ecnu-cryp-project/pull/33) 的 `e3b641b` 通过 [S6 旧邀请复测](progress/A-13-S6页面专项验收.md#17-关页和保留旧页)。单支在停编时切换场景仍有一次就绪超时，[S7 候选 17/18](progress/A-13-S7实验验收.md#旧邀请修复后的切换复验)，暂未合入。
3. **[#19](https://github.com/kirisaaame/ecnu-cryp-project/issues/19) 战术聊天室。** A 已提供 [Rust 编解码](20-混合信道加密与战术聊天室.md#72-帧和方向)。C 的 [#32](https://github.com/kirisaaame/ecnu-cryp-project/pull/32) 已[合入 A](https://github.com/kirisaaame/ecnu-cryp-project/commit/95eae894cfd034f6cdf0531d1c3f4c5d0914b44c)，修复旧流握手与关闭，流编号和代次对照 5/5。B 的 [#28](https://github.com/kirisaaame/ecnu-cryp-project/pull/28) 已合入 A。[双端实测](20-混合信道加密与战术聊天室.md#双端实测)已覆盖发送前限额、跨房隔离、换流和两种暂停位置的慢读。D 的 [#34](https://github.com/kirisaaame/ecnu-cryp-project/pull/34) 已做[页面复验](20-混合信道加密与战术聊天室.md#9-正式页面复验)。暂停、重播和限流提示已通过复验，单独关闭聊天后导出仍带原始房号，#34 暂未合入。C 的 [#35](https://github.com/kirisaaame/ecnu-cryp-project/pull/35) 已合入 A，双房活跃数依次为 2、1、2、1、0。[TC-X05](20-混合信道加密与战术聊天室.md#6-tc-x05-验收清单) 共 12 项，待同版签收。
4. **性能与交付。** [A-14](progress/A-14-性能采样准备.md) 已准备好采样工具。功能冻结后采集五轮。各阶段安排见[四人分工](13-项目交接与四人分工.md)和[实施计划](12-QUIC原型验证到最终落地过程计划.md)。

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
