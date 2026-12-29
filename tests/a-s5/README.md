# A · S5-05～16 真实房间联调

[验收口径](../../docs/progress/A-11-S5权威房间联调验收.md#4-提交证据与复验) · [C 的 PR #8](https://github.com/kirisaaame/codex-cryp-project/pull/8) · [固定房间的断线问题 #9](https://github.com/kirisaaame/codex-cryp-project/issues/9) · [大厅代数上限 #10](https://github.com/kirisaaame/codex-cryp-project/issues/10)

## 如何复测

在 A 目录运行 [run.mjs](run.mjs)。A 已包含正式房间，可传入当前目录 `.`，也可指定其他检出目录，该目录须包含正式的 `sgl-room`。测试复用 A 分支中 [B 的回环客户端](../s5/client.rs)、[A 的 Web 控制与限速客户端](wire.rs)和 [A 的固定数据](../fixtures/F-NORMAL.json)。每局由 [rooms.rs](rooms.rs) 在独立的回环端口启动 `RoomService`，通过 WebTransport 发请求。无需手动启动命令行服务。

使用仓库的 Rust 工具链、Clippy、Node.js 22 以上和 OpenSSL 3。先按项目说明在房间目录准备依赖和回环证书。如离线缓存缺包，先在该目录执行 `cargo fetch --locked`。测试客户端只信任本次回环 CA。

```powershell
$room = (Resolve-Path '.').Path
Push-Location $room
try {
  npm ci
  npm run quic:certs
} finally {
  Pop-Location
}
node tests/a-s5/run.mjs $room S5-09
node tests/a-s5/run.mjs $room
```

默认运行 S5 的 24 个场景，也可指定 `S5-05` 至 `S5-16` 中的一个编号。以下两组单独运行，不计入这 24 项。

- `node tests/a-s5/run.mjs $room S7-05` 验证会话票据与早期数据限制。
- `node tests/a-s5/run.mjs $room CHAT-CLOSE` 运行 [3 项房间回调检查](chat_actor.rs)。候选须提供 #32 的带流编号接口和 `chat_closed`。游戏使用两个回环客户端，聊天写端模拟。测试正常换代、队列满时关闭、旧流帧后紧跟旧关闭通知。详见[复审记录](../../docs/20-混合信道加密与战术聊天室.md#8-房间层复审)。
- `node tests/a-s5/run.mjs $room CHAT-STREAM` 比较本流取消、旧流在新申请等待时取消、旧流在新一代绑定后取消。沿用 #32 的带流编号接口。只有当前流能撤回申请。
- `node tests/a-s5/run.mjs $room CHAT-PRESSURE` 只用于已接线的组合版。两个真实回环客户端分别验证慢读时同步和出牌。暂停一端的聊天读取，及时消耗游戏推送。核对第 17 条待写记录不转发、双方各收到一次同代 `close{LIMIT}`、已排队记录按序排空、游戏仍可同步。这些测试单列，不计入默认 24 项。详见[双端实测](../../docs/20-混合信道加密与战术聊天室.md#双端实测)。

测试包以房间目录的锁文件为起点，离线生成独立的 Cargo 工程。每轮保存在 A 目录下的 `artifacts/a-s5/run-*/result.json`。程序只在内存里用原始命令编号匹配队列顺序。结果文件保留版本、场景、匿名顺序、裁决、回收计数和通过状态。测试文件如尚未提交，`checkout` 仅标识本地基线。任一场景失败或观测不完整均返回非零退出码。对照不同检出目录时，请为各自设置独立的 `CARGO_TARGET_DIR`，避免混用构建产物。

## 2026-12-28 本机复测

Windows，Rust 1.100.1 GNU，Node.js 24.15.0。用 C 的 `5e9310f` 与包含 B 的 `a02508d` 修订的集成版分别复验，原有 23 项均通过。补上失败终局触顶测试后，集成版 S5-09 为 6/6，S5-15 为 2/2，全量 24/24。旧版 `af1dbb9` 的 [22/23 记录](../../docs/progress/A-12-S5接口联调.md#8-提前重开与停服复验)保留作对照。

| 用例 | 场景和实测 | 结果 |
|---|---|---|
| S5-05 | 首次出牌、原样重发 21 次、换键序、同号改目标、再发原文。25 次中成功 1 次、重复 23 次、冲突 1 次。队友收到 1 次推送，能量 2，敌人生命 54，手牌 4，REV 6。 | 通过 |
| S5-06 | 原连接丢弃首次回执，队友结束回合。重发获得原 `applied` 和提交版本 6，同时收到 REV 7 的当前快照。 | 通过 |
| S5-06 | 普通房间开战后，乙收到甲的 REV 6 出牌推送，甲直接断线。乙收到中止通知，REV 7。新连接入房返回 `ROOM_FULL`。 | 通过 |
| S5-06 | F-NORMAL 中止后新连接收到 `INVALID_PHASE`，没有取得旧座位、视角或原裁决。幸存连接仍能同步。 | 通过，见 [#9](https://github.com/kirisaaame/codex-cryp-project/issues/9#issuecomment-8145674646) |
| S5-07 | 零能量时被拒。第 2 回合原样重发返回原拒绝 `INSUFFICIENT_ENERGY` 和空提交版本。新编号提交旧回合请求返回 `ROUND_MISMATCH`。能量仍为 3，REV 9。 | 通过 |
| S5-08 | 同一张牌连续写入两个不同编号，先写完两条再读回执。只有首次成功，另一次为 `CARD_NOT_OWNED`。 | 通过 |
| S5-08 | F-WIN 中双方同时打出致胜牌，首条进入 Victory，另一条为 `INVALID_PHASE`，REV 6。 | 通过 |
| S5-08 | 双人同时结束回合，REV 5 → 6 → 7。第 7 版有一次结束回合、两名玩家各一次敌方伤害和一次新回合开始。 | 通过 |

三项并发测试都在独立新房按观测到的出队顺序重放。运行器用服务端的 `room_dequeued` 日志核对两次顺序。各场景另查双视角、重复推送、断线回调和清理。清理成功不能抵消身份断言失败。

## 大厅、回收、容量与 AI

[生命周期测试](lifecycle.rs)检查重开、迟到的入房确认、两房隔离、重启和固定终局。[容量测试](pressure.rs)借助测试调度控制请求和写端的先后顺序。[WebTransport 客户端](wire.rs)检查限速和 Web 快速开局。均调用原版房间服务。

| 用例 | 场景和实测 | 结果 |
|---|---|---|
| S5-09 | 重发准备、开战与重开取得原裁决，另号同值为 `noop`。第 2 代新战斗拒绝三条过期命令。 | 通过 |
| S5-09 终局 | 最大代数下房主获胜后重开，先收到 `INVALID_PHASE`，再向双方发送 `RoomClosed(expired)`、Closed 快照和 FIN。清理后计数归零。 | 通过 |
| S5-09 非房主 | 同一终局下非房主重开收到 `NOT_HOST`，双方同步不变，保留两个绑定。 | 通过 |
| S5-09 相邻代数 | 从 4294967293 获胜，重开进入 4294967294。双方准备并开战，房主提前重开被拒，仍能同步、结束回合。 | 通过 |
| S5-09 最大代数 | 从 4294967294 获胜，重开进入 4294967295。战斗中提前重开返回 `INVALID_PHASE`，REV 保持 10，双方仍能同步并继续行动。 | 通过，见[A 的复验](https://github.com/kirisaaame/codex-cryp-project/issues/10#issuecomment-8147416601) |
| S5-09 失败终局 | F-LOSE 从最大代数开局，双方结束回合进入 Defeat。房主重开先被拒绝，双方随后收到 `RoomClosed(expired)` 与 FIN，房间、绑定、缓存和 AI 任务归零。 | 通过 |
| S5-10 | 入房确认前断线，旧句柄返回 `Closed`。替补入座后才执行旧连接清理，替补仍能同步。 | 通过 |
| S5-11 | 四连接两房并行。第一房中止，第二房的手牌和缓存未变，继续至第 2 回合 REV 8。 | 通过 |
| S5-12 | 正常离房先得回执再读到 FIN。失联的旧句柄关闭，同端口重启更换实例，旧房号返回 `ROOM_NOT_FOUND`。 | 通过，停服专项另测 |
| S5-13 | 缓存预算设为 1，耗尽后拒绝新变更，前后两次重发都取到原裁决。双方均可同步、离开。 | 通过 |
| S5-14 | 突发 52 次同步能触发限速并恢复。另将房间队列设为 1，满时返回 `SERVER_BUSY`，同号重试只生效一次。暂停读取并控制写端调度，输出队列达到 128 后依次观察到 `Full` 与 `Closed`，队友收到中止通知。 | 三项通过 |
| S5-15 | F-WIN、F-LOSE 分别核对 V-07、V-10，终局拒绝继续出牌。房主重开，双方重新准备并取得新战斗号。 | 两项通过 |
| S5-16 | 真人与 AI 同名，其他连接无法挤占 AI 座位。核对手牌投影、AI 推送以及任务峰值 1，胜利离房后资源归零。 | 通过 |

输出队列检查用受控调度填满真实队列，不能据此推算公网慢读耗时。大厅代数只在内存里设置初值，后续重开、准备和开战均走真实命令。计数与裁决分别判定，测试主动断开后的清理不能替代服务端主动关房。

## 快速复验

先运行 `node tests/a-s5/run.mjs . S5-09` 和 `node tests/a-s5/run.mjs . S5-15`，再用 `node tests/a-s5/run.mjs .` 跑全部 24 项。S5-01～04、Firefox 和 Ctrl+C 停服另见 [A-12](../../docs/progress/A-12-S5接口联调.md#9-s5-集成验收)。
