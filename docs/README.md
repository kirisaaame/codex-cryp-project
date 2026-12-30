# SecureGameLink 交接入口

项目用合作打牌触发密码学实验，**右侧节点动画**是展示重点。玩家通过证书校验、正常出牌、重复请求、伪造数值四个场景，观察传输保护和服务端裁决分别解决什么问题。

## 当前做到哪一步

**[#5](https://github.com/kirisaaame/ecnu-cryp-project/pull/5) 仍是草稿，[#45](https://github.com/kirisaaame/ecnu-cryp-project/pull/45) 和 [#46](https://github.com/kirisaaame/ecnu-cryp-project/pull/46) 均已合入 A。A 的[双流入口](progress/A-08-局域网聊天入房授权.md#6-新入口怎么用)已通过本机回环。两台实体机只验过免密对战。** 2026-12-29，[#26](https://github.com/kirisaaame/ecnu-cryp-project/pull/26) 已将 [#6](https://github.com/kirisaaame/ecnu-cryp-project/issues/6) 的依赖更新单独合入主线。其余改动和复测结果见 [A-10](progress/A-10-分支审查.md)。

| 版本 | 可复验的内容 |
|---|---|
| [main@b3192db](https://github.com/kirisaaame/ecnu-cryp-project/commit/b3192db7c3e9811989ebedf591640418dc9d8f14) | Web 对局、双轨迹、[QUIC 原型](../prototypes/quic-echo/README.md)、[Rust 战斗规则](17-C部分交接说明.md)、停服修复和 [B-15 工具](progress/B-15-S5真实房间联调计划.md)。依赖为 ws 8.23.4、fast-uri 3.1.9 |
| `codex/a-protocol` | 含主线和局域网 WSS。[S5 房间](progress/A-12-S5接口联调.md#9-s5-集成验收)在本机通过 16/16，[S6 页面](progress/A-13-S6页面专项验收.md#14-合入后的正式验收)在 `95e6c4c` 签收 16/16。复测正式房间请用[这份交接说明](19-S5房间服务实现与交接.md) |

## 接下来做什么

1. **双机验收。** A、D 的[三轮免密对战](https://github.com/kirisaaame/ecnu-cryp-project/issues/2#issuecomment-8188600674)已经完成。先按[新入口说明](progress/A-08-局域网聊天入房授权.md)与 [#42](https://github.com/kirisaaame/ecnu-cryp-project/issues/42#issuecomment-8190594923) 核对固定端口、真实规则及退出，再按 [#43](https://github.com/kirisaaame/ecnu-cryp-project/issues/43) 的 22 张快照更新页面。之后两台电脑同版互换房主，复验密码房、重启、聊天和出牌。见[现场清单](20-混合信道加密与战术聊天室.md#10-双机复验)。
2. **S7 实验。** [#33](https://github.com/kirisaaame/ecnu-cryp-project/pull/33) 已合入 A。[切换和退出复验](progress/A-13-S7实验验收.md#合入版复验)通过。[#14](https://github.com/kirisaaame/ecnu-cryp-project/issues/14#issuecomment-8193366589) 记录了早期复测。B 已处理冲突，[#46 合入版](progress/A-13-S7实验验收.md#普通房首次启动与局域网入口隔离)通过自然首轮、三组对照和 S7 串并行各 16 项，历史超时仍跟踪。
3. **战术聊天室。** [#34](https://github.com/kirisaaame/ecnu-cryp-project/pull/34) 已合入 A。双方使用本机 QUIC 的 `/game-chat` 或 Windows 专用 `node server/lan/windows.mjs --chat`，入房后另行核对聊天指纹。[关流后导出、限流和回放](20-混合信道加密与战术聊天室.md#关流后的导出)通过复验。[#19](https://github.com/kirisaaame/ecnu-cryp-project/issues/19#issuecomment-8190720868) 按 [TC-X05](20-混合信道加密与战术聊天室.md#6-tc-x05-验收清单) 单独签收，[本机通过 9/12](20-混合信道加密与战术聊天室.md#本机聊天与对局复测)，剩余真人指纹核对、新版节点复验和真实输入法。[#47 第二轮复审](progress/A-13-改版与双机验收.md#pr-47-第二轮复审)通过了教学摘要、缩放、联动和编号检查。选牌后按 Esc 退出图解会清空选择，等待 D 修复。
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
