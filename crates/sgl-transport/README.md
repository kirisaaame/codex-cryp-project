# B-01 · Rust 房间接入指南

[端点](src/server.rs)负责在 IPv4 和 IPv6 回环地址监听。[会话](src/session.rs)管理连接、帧、限流、Hello 和回执顺序。[原型处理器](../../prototypes/quic-echo/src/session.rs)展示最小实现。[双连接测试](src/session_tests.rs)展示如何把连接句柄交给另一个任务并定向投递。

## 从仓库根目录复验

```powershell
cargo test -p sgl-transport --locked session_tests -- --nocapture
```

测试在内存里生成临时 localhost 证书，仅本次客户端信任它。服务端在动态端口接收真实 WebTransport 连接，不需要 Firefox 或本地证书文件。两个客户端同时完成 Hello，再以同一个命令编号发起请求。断言覆盖连接上下文、消息序号、错误隔离、定向投递、致命回执、正常 FIN、额外双向流、旧句柄失效与单次断线通知。房间使用模拟处理器。

## C 的接入点

在 Tokio 运行时中构造 `Server::bind(4433, dir, Duration::from_secs(30))?`，其中 `dir` 指向含 `server.pem` 与 `server-key.pem` 的目录。调用 `server.serve(handler, stop).await`。停止信号 `stop` 是输出 `anyhow::Result<()>` 的 Future。端点只接受 `https://localhost:3000` 发往 `https://localhost:<port>/game` 的应用会话。原型的 `serve_connections` 仅用于编号回显。

| 接口 | C 负责的操作 | B 保证的行为 |
|---|---|---|
| `Handler::handle(&self, peer: &Peer, request: Request)` | 按 `peer.context()` 绑定玩家。把 `peer.clone()` 和已校验请求放入有界房间队列。回调同步返回 | 每条通过会话检查的非 Hello 请求按本连接顺序交付一次，含 `Request::Web`。协议版本、结构、Hello 顺序与游戏请求实例错误由 B 直接回复 |
| `Peer::context()` | 使用完整 `ConnectionContext` 作键，拒绝客户端自报身份 | 每次启动生成一个 `server_instance_id`，每条连接另有独立 `connection_id`，均为服务端生成的 UUID v4 |
| `peer.send(command_id, body)` | 从房间保存的句柄选取接收者，分别生成其可见内容。请求回执使用 `Some(request.id())` | 同步尝试入队，唯一写者按队列顺序分配从 1 开始的 `message_seq`，再调用协议编码器、校验 Schema 并写帧。返回成功只表示入队 |
| `Handler::disconnected(&self, context: ConnectionContext)` | 仅清理匹配上下文的绑定、通知房间。允许找不到绑定 | 每条已接受的应用会话通知一次，包括未完成 Hello、异常及任务取消。通知前所有该连接的句柄失效 |

房间事务内不等待网络。不同连接可以并发进入同一处理器，房间串行化、业务幂等和玩家投影由 C 负责。同号重试仍是一次新的输入，B 不缓存业务结果。对端发 FIN 后会话处理已读帧并排空已入队输出，随后关闭。房间异步任务不能假定 FIN 后仍能投递。

- 输入队列 64，输出队列 128。每秒 20 帧，突发 40。超过令牌额度的帧直接返回 `RATE_LIMITED`，不解码或投递。持续超限 5 秒关闭。
- `SendError::Full` 表示输出队列已满，触发该连接终止。`SendError::Closed` 表示已关闭或正在收尾。不要转投其他连接。编码失败或写超时也终止连接。致命回执入队后拒绝后续投递，正常情况下排空后发送 FIN。
- 目前沿用 v1 的 `HelloAck`（`coop-demo-v1`、`normal`）和 `ProtocolError`。A 补齐业务回复与便捷控制编码后再对接真实投影。原型 `--frames` 仍在 Hello 后限时 10 秒、总计 30 秒。通用入口默认不加这两个原型期限，未入房计时和入房后的空闲策略待 B-05。

浏览器复验按[原型运行指南](../../prototypes/quic-echo/README.md)执行。
