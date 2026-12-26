# B-01 / B-05 · Rust 房间接入指南

[端点](src/server.rs)负责在 IPv4 和 IPv6 回环地址监听。[会话](src/session.rs)管理连接、帧、限流、Hello 和回执顺序。[原型处理器](../../prototypes/quic-echo/src/session.rs)展示最小实现。[双连接测试](src/session_tests.rs)展示如何把连接句柄交给另一个任务并定向投递。

## 从仓库根目录复验

```powershell
cargo test -p sgl-transport --locked session_tests -- --nocapture
cargo test -p sgl-transport --locked --lib -- --include-ignored --nocapture
```

测试在内存里生成临时 localhost 证书，仅本次客户端信任它。服务端在动态端口接收真实 WebTransport 连接，不需要 Firefox 或本地证书文件。两个客户端同时完成 Hello，再以同一个命令编号发起请求。断言覆盖连接上下文、消息序号、错误隔离、定向投递、致命回执、正常 FIN、额外双向流、旧句柄失效与单次断线通知。房间使用模拟处理器。

第二条命令包含默认跳过的两个真实时间对照。一个客户端入房后等待 31 秒再发请求，另一个在入房后停止处理 QUIC 包，保留套接字且不发关闭信号。详见 [B-05 验收记录](../../docs/progress/B-05-连接生命周期与异常收尾.md)。

## C 的接入点

在 Tokio 运行时中构造 `Server::bind(4433, dir, Duration::from_secs(30))?`，其中 `dir` 指向含 `server.pem` 与 `server-key.pem` 的目录。调用 `server.serve(handler, stop).await`。停止信号 `stop` 是输出 `anyhow::Result<()>` 的 Future。默认只接受 `https://localhost:3000` 发往 `https://localhost:<port>/game` 的应用会话。原型的 `serve_connections` 仅用于编号回显。

[B-07 隔离启动器](../../prototypes/quic-echo/isolation.mjs)先绑定 HTTPS。Rust 使用 `Server::bind(0, dir, idle)?.with_page_port(page_port)?` 指定本轮唯一允许的 localhost Origin，`server.port()` 返回实际 UDP 端口。页面端口不能为 0 或 HTTPS 隐式端口 443。默认入口无需传入新参数。

| 接口 | C 负责的操作 | B 保证的行为 |
|---|---|---|
| `Handler::experiment()` | 实验处理器从不可变启动配置返回 `Some((scenario, run_id))`。使用 Schema 已有场景名及 UUID v4，入房时核对编号。普通处理器保留默认 `None` | 用该配置填写 HelloAck。普通模式仍为 `normal` 和 `null`，客户端请求不能指定处理器场景 |
| `Handler::handle(&self, peer: &Peer, request: Request)` | 按 `peer.context()` 绑定玩家。把 `peer.clone()` 和已校验请求放入有界房间队列。回调同步返回 | 每条通过会话检查的非 Hello 请求按本连接顺序交付一次，含 `Request::Web`。协议版本、结构、Hello 顺序与游戏请求实例错误由 B 直接回复 |
| `Peer::context()` | 使用完整 `ConnectionContext` 作键，拒绝客户端自报身份 | 每次启动生成一个 `server_instance_id`，每条连接另有独立 `connection_id`，均为服务端生成的 UUID v4 |
| `peer.mark_joined()` | 仅在房间确认绑定后调用，允许从房间任务持有的克隆句柄调用。若返回 `Closed`，按原上下文撤销该绑定 | 成功后解除未入房期限，已入房时重复调用无副作用。仅收到请求或拒绝入房均不会延长期限 |
| `peer.send(command_id, body)` | 从房间保存的句柄选取接收者，分别生成其可见内容。请求回执使用 `Some(request.id())` | 同步尝试入队，唯一写者按队列顺序分配从 1 开始的 `message_seq`，再调用协议编码器、校验 Schema 并写帧。返回成功只表示入队 |
| `peer.send_web(command_id, body)` | 传入控制请求原编号和 `WebBody`，证书结果仅用于独立探针 | 与游戏消息共用发送队列，带 `web-demo/1` 版本，无 `message_seq` |
| `peer.send_and_finish(command_id, body)` | 确认离开后传入最后一条回执。拒绝离开且仍需保留会话时用普通 `send` | 最后回执入队与禁止追加消息在同一个临界区内完成。写者按序排空并发送 FIN，失败则断线 |
| `Handler::disconnected(&self, context: ConnectionContext)` | 仅清理匹配上下文的绑定、通知房间。允许找不到绑定 | 每条已接受的应用会话通知一次，包括未完成 Hello、异常及任务取消。通知前所有该连接的句柄失效 |

房间事务内不等待网络。不同连接可以并发进入同一处理器，房间串行化、业务幂等和玩家投影由 C 负责。同号重试仍是一次新的输入，B 不缓存业务结果。对端发 FIN 后会话处理已读帧并排空已入队输出，随后关闭。房间异步任务不能假定 FIN 后仍能投递。

- 输入队列 64，输出队列 128。每秒 20 帧，突发 40。超过令牌额度的帧直接返回 `RATE_LIMITED`，不解码或投递。持续超限 5 秒关闭。
- `SendError::Full` 表示输出队列已满，触发该连接终止。`SendError::Closed` 表示已关闭或正在收尾。不要转投其他连接。编码失败或写超时也终止连接。致命回执入队后拒绝后续投递，正常情况下排空后发送 FIN。
- [类型化回复](../sgl-protocol/src/replies.rs)覆盖 7 类游戏回复和 2 类 Web 控制回复。主动推送使用 `None`，同步状态回复仍需原请求编号。当前 `NoRooms` 仅模拟处理器，见[真实房间接入步骤](../../docs/progress/A-12-S5接口联调.md)。

## 生命周期

| 状态 | 起点与期限 | 结束条件 |
|---|---|---|
| 建连 | 从接收连接开始，握手、请求检查与接受共用 5 秒 | 通过后创建上下文。建连失败不产生房间回调 |
| 等待 Hello | 从接受会话开始 5 秒，含等待第一条双向流 | 首个有效 Hello 进入未入房状态 |
| 未入房 | 从 Hello 通过开始 10 秒 | 房间确认后调用 `mark_joined`。重复 Hello、错误请求和排队均不续期 |
| 已入房 | 通用入口没有总时长上限，按上述配置使用 QUIC 空闲 30 秒和 keepalive 5 秒 | 等待队友期间保活仍有效。主动离开、失联、协议错误或停服触发收尾 |
| 关闭 | 读端正常 EOF 后处理已读帧，主动退出或致命回执后停止接收新命令 | 正常排空后等待 FIN 确认，最多 5 秒。队满、写失败、对端停止读取或超时会终止会话。每条已接受会话只通知一次断线 |

帧头从第一个字节开始、正文从完整头部开始，各有固定 5 秒。每帧写入限 5 秒。只有原型调用 `with_probe_limits` 设置总期限，编号回显为 5 秒，`--frames` 为 30 秒。

浏览器复验按[原型运行指南](../../prototypes/quic-echo/README.md)执行。
