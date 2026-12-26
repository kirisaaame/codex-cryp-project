# B-02 · 纯静态 HTTPS 服务

**已验证 · 2026-12-23**　`dev_B` 基线 `b79ccab` 加本次改动。仅运行静态 HTTPS 和 Rust 帧原型时，Firefox 能加载游戏资源和两份 Schema，通过 WebTransport 完成 Hello。停掉 UDP 端点后验证页仍可刷新，重试失败且未回退到 WS。范围为独立原型，真实游戏联调待 S5–S6。

## 接口与运行

按[运行指南](../../prototypes/quic-echo/README.md#b-02-纯静态-https)准备本机证书和临时 Firefox。从仓库根目录运行 `npm run quic:static` 自动复验。单独运行 `npm run start:static` 只启动页面服务，需另外运行 `npm run quic:frames` 才能完成 Hello。

| 入口 | 约定 |
|---|---|
| [静态服务](../../server/static.mjs) | `await serveStatic()` 返回异步关闭函数。只监听 IPv4 和 IPv6 回环，要求 Host 为 `localhost:3000`。证书读取或绑定失败时启动报错，释放已绑定的监听器。命令行支持 Ctrl+C 退出 |
| [共用 HTTPS](../../server/loopback-https.mjs) | 与 [S1 页面](../../prototypes/quic-echo/serve.mjs)共用证书加载、TLS 1.3 和监听逻辑。静态模式 CSP 使用 `connect-src 'self' https://localhost:4433`。仅 S2 实验显式增加 4434、4435 |
| [资源白名单](../../server/assets.mjs) | 与 [旧入口](../../server/index.mjs)共用静态文件解析。仅接受 GET、HEAD。发布 `web/public` 支持的资源、三类浏览器模块、共享卡牌、Schema 校验模块和两份 JSON 合同。验证页另外映射 `/frames`、`/frames.mjs`、`/frames.css`、`/mark.svg`，避免覆盖游戏的 `/style.css` |
| 开发对照 | `npm start` 仍提供 Node 游戏、健康检查、WS/WSS 和独立 TLS 探针。静态入口不导入这些组件，也不代理游戏消息。两种模式不能同时占用 TCP 3000 |

## 给 D 的接入说明

1. [首页脚本](../../web/public/main.mjs)会请求 `/api/health` 并读取 `tls_lab`。静态模式实测返回 404，旧页面会提示启动 `npm start`。请在显式 WS 对照模式保留该请求及旧探针提示，QUIC 模式用会话的 `onStatus` 展示连接进度。
2. 首页直接读取 [WebSocket 适配器](../../web/transport/websocket.mjs)的传输名称，HTTPS 下即显示「本机 WSS · TLS」。[控制器](../../web/game/controller.mjs)也直接传入 `openWebSocket`，发起游戏时会请求同源 `/socket`，静态服务不接受升级。页面标签不能证明已经建连。
3. 按 [S3 接口示例](../15-B模块S3阶段交接文档.md#42-前端接入示例)共用 `selectTransport()` 返回的 `openTransport` 和 `transportName`。仅开发对照显式选 `'ws'`。QUIC 使用 `https://localhost:4433/game`，等待 `session.connect()` 确认 Hello 后才允许入房。超时显示连接失败，不切协议。
4. A 补齐回复合同、C 接入真实房间并通过 S5 后，D 切换首页。首次联调只开静态服务与 Rust 游戏服务，双窗口建房、加入，核对各自的快照和服务端 UDP 记录，再验收双人及 AI 通关。

## 复验与证据

Windows x64，Node.js 24.22.1，npm 11.7.0，Rust/Cargo 1.100.1，Playwright 1.56.1，Firefox 142.0.1，协议 v1。先编写[静态专项测试](../../prototypes/quic-echo/static.test.mjs)，首次运行因缺少服务入口报 `ERR_MODULE_NOT_FOUND`，提取实现后 3 项均通过。覆盖两种回环、Host、方法、CSP、资源内容、私钥和服务端文件隔离，以及同源 WebSocket 升级返回 404。

[浏览器验收](../../prototypes/quic-echo/verify-s3.mjs)使用 `--static` 切换服务，沿用 S3 的帧边界测试。证据目录为 `artifacts/quic/B02-8c56a31e-bc1e-445b-ae02-0a042663f62f/`。

- `browser.jsonl` 与 `frames.png` 记录 1280 × 720 下的验证页。两份 Schema 均加载成功。点击「验证会话」后依次收到 `HelloAck`、`UNKNOWN_FIELD`、`SERVER_BUSY`。最后一条表示原型尚未接入房间。
- `rust.jsonl` 的会话 1 协商 h3，连接 ID 为 `e44253d1-778e-4f2a-9b5f-555deec90162`，Hello 命令 ID 为 `93588881-f36f-42e2-bb5c-82a06e6cd4bf`，UDP 4433 收 15 个数据报、发 14 个。
- 仅停 Rust 后重新加载 `/frames` 返回 200。再次点击后显示「验证失败 · QUIC 连接超时。」回执为空，未观察到 WebSocket、页面异常或验证页控制台警告。命令退出码 0，`evidence.jsonl` 末条为 `passed`。

## 同版本回归

以下证据路径相对于 `artifacts/quic/`，原始材料和证书留在本机。

| 命令 | 结果 |
|---|---|
| `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets --locked -- -D warnings` | 通过 |
| `cargo test --workspace --locked`、`cargo test -p sgl-transport --locked -- --ignored` | 默认 17 项通过，另跑长连接及失联 2 项通过 |
| `npm test`、`npm run quic:certs` | Node 42 项通过，复用有效本地证书 |
| `npm run quic:test` | `S01-a3677d25-3929-4c10-ba72-449c47fc2641/browser.jsonl` 末条 passed，端口重绑通过 |
| `npm run quic:s2` | `S02-5f03ae73-c9be-42c8-8e43-ebbc9fbaa6e1/evidence.jsonl` 末条 passed |
| `npm run quic:s3` | `S03-89373181-15e3-46e1-8402-a90736e78af9/evidence.jsonl` 末条 passed，原型入口保留 |
| `npm run test:e2e` | 旧 WS 游戏 9 项通过，含迟到回执、双窗口和 AI |
| `git diff --check`、`git status --short` | 无空白错误，私钥和原始日志未被跟踪。TCP 3000、3001 和 UDP 4433–4435 均无残留监听 |
