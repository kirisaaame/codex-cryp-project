# B-01 · Rust 传输层提取记录

**已验证 · 2026-12-23 · 独立传输层和模拟处理器**。本次检验两条真实 WebTransport 连接能否共用一个业务处理器，各自按序收发，且一端关闭时另一端可继续工作。真实房间留到 S5 联调。

## 版本与变更

基于 `dev_B` 的 `5c05f9b` 加本次工作区修改。Windows x64，Rust / Cargo 1.100.1、Node.js 24.22.1、npm 11.7.0、Firefox 142.0.1。沿用 v1 合同、`coop-demo-v1`、wtransport 0.7.2、rustls 0.23.49。传输库直接依赖 `sgl-protocol` 和 Tokio 运行时，测试启用 wtransport 的 `self-signed` 生成内存证书。Cargo.lock 的 SHA-256 为 `8EF559802D4D923CBDFC149ED49C514E31BDC4EF884553CD6F35F3D985A44BFB`。

- [端点](../../crates/sgl-transport/src/server.rs)管理双栈回环监听、最多 16 条并发会话、握手与来源检查、拒绝单向流和 Datagram、UDP 记录及停服。
- [会话](../../crates/sgl-transport/src/session.rs)接收单条应用双向流，复用帧模块和严格协议解码器。每连接独立限流、编号和队列，唯一写者编码并按序发送。克隆的句柄可交给房间任务，关闭后失效。详见 [C 的接入指南](../../crates/sgl-transport/README.md)。
- [原型入口](../../prototypes/quic-echo/src/main.rs)保留回显、实验用证书选择、协商观测和超时参数。[NoRooms](../../prototypes/quic-echo/src/session.rs)继续对合法建房和便捷控制返回 `SERVER_BUSY`。

## 复验结果

先写[双连接专项测试](../../crates/sgl-transport/src/session_tests.rs)，初次编译因缺少新接口失败。接入后为测试地址解析器补齐 `Debug`，随后下列检查全部通过。固定端口的命令串行执行。原始记录在本机 `artifacts/quic/` 下，不提交私钥、测试日志或浏览器配置。

| 实际命令 | 结果与证据相对路径 |
|---|---|
| `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked -- -D warnings` | 通过 |
| `cargo test --workspace --locked` | 协议 3 项、传输 7 项通过 |
| `cargo test -p sgl-transport --locked session_tests -- --nocapture` | 单独连续 5 轮通过，`B01-6c47c8b8-6427-4db8-ba1f-bb9c86d8e322/sessions-1.log` 至 `sessions-5.log` |
| `npm test` | 41 项通过，含会话回执回归 |
| `npm run quic:certs` | 复用本机有效证书，未更改系统信任 |
| `npm run quic:test` | `S01-0df07f13-edde-44a1-890a-71f0f2eaa35c/browser.jsonl` 末条 passed，停服及重绑通过 |
| `npm run quic:s2` | `S02-d27cfc25-1637-4856-ad61-39dd5453dc49/evidence.jsonl` 末条 passed，错误 CA、错误主机名均未处理应用请求 |
| `npm run quic:s3` | `S03-9149d267-771a-418c-8379-bec8c0ec962c/evidence.jsonl` 末条 passed，离线时未发起 WebSocket |
| `npm run test:e2e` | 9 项通过，含迟到回执，仅证明旧 WS 游戏基线 |
| `git diff --check`、`git status --short` | 无空白错误。未跟踪本地证书和运行产物。TCP 3000、3001 与 UDP 4433–4435 无残留监听 |

首轮专项测试中，会话 1 和 2 的 HelloAck 序号均为 1。会话 2 先收到 `INSTANCE_MISMATCH`。同一个命令 `aa3ecd76-76af-40c5-b270-ed8998793dce` 在会话 2 收到序号 3，在会话 1 收到序号 2。会话 1 单独收到后续定向消息。会话 2 收到致命版本错误后结束，会话 1 仍完成下一次请求和正常 FIN。额外双向流被拒，独立任务投递致命回执后旧句柄不能追加消息。各连接的断线事件各出现一次。

Firefox 的 S3 会话 1 依次收到 `HelloAck`、`UNKNOWN_FIELD`、`SERVER_BUSY`。会话 2 在第 7 条收到致命错误。会话 9 拒绝第二条流，会话 10 在只收到帧头后约 5 秒超时。

## 联调依赖

接口供 A、C 复核。A 补齐业务回复与控制消息编码，C 完成 Q-S4、房间串行裁决、玩家绑定、投影和断线回收后，先替换模拟处理器复验双端入房及同号请求，再验竞争出牌和断线中止。B-05 的入房状态、长局及完整异常矩阵另行验收。
