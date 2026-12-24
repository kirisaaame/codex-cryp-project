# S1 至 S3 浏览器和 Rust 的 QUIC 原型

本原型独立于 Node 游戏。浏览器访问 `https://localhost:3000`，用 WebTransport 直连 Rust 的 `https://localhost:4433/game`。Node 只提供 HTTPS 静态文件。S1 和 S2 使用 4 字节大端无符号编号，发出后关闭写端。S3 通过同一双向流连续收发带长度前缀的 JSON 帧。两种模式独占相同的端口，不能同时运行。

## 首次准备

以下命令均从仓库根目录的 PowerShell 执行。需要 Node.js 22+、OpenSSL、rustup、Visual Studio C++ Build Tools 和 Windows SDK。若新安装的 Cargo 尚未进入当前终端，可先执行 `$env:Path = "$HOME\.cargo\bin;$env:Path"`。OpenSSL 不在 PATH 时设置 `$env:OPENSSL_PATH` 为可执行文件完整路径。

```powershell
rustup toolchain install 1.100.1 --profile minimal --component rustfmt,clippy
npm ci
$env:PLAYWRIGHT_BROWSERS_PATH = "$PWD\.browser-cache"
npx playwright install firefox
npm run quic:certs
npm run quic:test
```

最后一条命令自动执行 JS 与 Rust 测试、构建、启动双端、浏览器验收并关闭服务。运行前请先退出占用 TCP 3000 的旧 Demo 或手动启动的原型。Rust 需要 UDP 4433。两个服务都只绑定 `127.0.0.1` 和 `::1`。测试不会结束外部进程。工具默认从仓库的 `.browser-cache` 查找 Firefox，也尊重显式指定的 `PLAYWRIGHT_BROWSERS_PATH`。

## B-02 纯静态 HTTPS

完成首次准备后，在根目录运行 `npm run quic:static`。它先检查证书和静态资源，再自动启动静态 HTTPS、Rust 帧原型和临时 Firefox。验收会关闭自己启动的服务。先留出 TCP 3000 和 UDP 4433，避免与 `npm start`、`quic:page` 或手动原型同时运行。成功时退出码为 0，`artifacts/quic/B02-<UUID>/evidence.jsonl` 末条为 `"result":"passed"`。

手动复验时在三个终端各运行一条命令，等前两个服务就绪后启动第三个。

```powershell
npm run start:static
npm run quic:frames
npm run quic:browser -- --frames
```

在 [验证页](https://localhost:3000/frames)点击「验证会话」，应依次看到 `HelloAck`、`UNKNOWN_FIELD` 和 `SERVER_BUSY`。只在第二个终端按 Ctrl+C，刷新验证页仍应成功，再次验证应失败且无回执。关闭测试窗口，再用 Ctrl+C 停止静态服务。

[首页](https://localhost:3000/)提供现有游戏资源，仍会调用不存在的 `/api/health` 并显示 WSS 标签。静态入口不提供游戏或 TLS 探针，现阶段请用 `/frames` 核对 QUIC。详见 [B-02 验证与 D 接入说明](../../docs/progress/B-02-纯静态HTTPS服务.md)。

## B-03 双客户端无头测试

在仓库根目录运行 `npm run quic:dual`。需要 Node.js、OpenSSL 和 Rust 工具链，首次准备可跳过 Firefox 安装。先释放 UDP 4433。此命令检查本地证书，构建并启动 Rust 帧原型和原生客户端，运行结束后停止自己启动的服务。无需启动 HTTPS、浏览器或旧 WS 游戏。

每轮依次运行两组独立客户端。第一组并发 Hello，使用相同命令编号发送不同请求，再按固定顺序重放四条请求，最后关闭一端并检查另一端。第二组让慢端停止读回执，正常端在阻塞期间及慢端断开后各发送一次。慢端预期出现一次 `event=write_timeout` 和连接错误。未出现写超时或正常端同时失联均判失败。

通过条件为退出码 0 且 `artifacts/quic/B03-<UUID>/evidence.jsonl` 末条含 `"result":"passed"`。用 `connection_id` 关联 `client.jsonl` 和 `rust.jsonl`，再按 `command_id`、本地 `attempt_id` 和连接内 `message_seq` 核对。当前使用 `NoRooms` 模拟处理器，`SERVER_BUSY` 和 `NOT_JOINED` 为预期回执。真实房间接入见 [B-03 记录](../../docs/progress/B-03-双客户端无头测试.md)。

## B-04 教学事件与离线回放

无需启动服务即可运行 `node --test tests/traces.test.mjs`，按记录顺序回放[四条脱敏样例](../../tests/fixtures/b04-traces.json)。D 可直接使用 [replayTrace](../../web/transport/trace.mjs) 读取每条样例的 `connection` 和 `commands`，接入方法见[事件接口与联调记录](../../docs/progress/B-04-右栏事件与回放.md)。

完成首次准备后，从根目录运行 `npm run quic:traces`。留出 TCP 3000 和 UDP 4433。脚本使用临时 Firefox 和 S2 信任根，先直连 Rust 帧原型，核对正常握手、夹带 damage 的出牌请求和切换到另一 CA 后的连接失败。随后关闭原型，在独立动态端口显式启动 Node WS 对照，采集正常出牌和同号重发。各场景核对重播前后发送计数相等。

成功时 `artifacts/quic/B04-<UUID>/evidence.jsonl` 末条含 `"samples":4,"result":"passed"`。同目录 `samples.json` 用于对照本轮日志，`fixture.json` 使用替代 UUID 并清空日志引用，供离线展示。复跑不会覆盖仓库样例。诊断单列在 `diagnostics.jsonl`，浏览器未细分的连接失败保持未判定。

## S3 应用帧验收

端点与帧会话已提取到 [sgl-transport](../../crates/sgl-transport/README.md)。独立验证 B-01 可运行 `cargo test -p sgl-transport --locked session_tests -- --nocapture`，使用动态回环端口、临时证书和模拟业务处理器。

首次准备后执行 `npm run quic:s3`。先关闭手动启动的演示和其他原型，释放 TCP 3000 与 UDP 4433。脚本复用 S1 证书，执行双端单元测试和 Firefox 验收，结束后关闭自己启动的服务。验证结果在 `artifacts/quic/S03-<UUID>/`。命令退出码为 0 且 `evidence.jsonl` 末行含 `"result":"passed"` 即通过。

手动演示时分别在三个终端执行下列命令，前两个服务就绪后再启动第三个。

```powershell
npm run quic:frames
npm run quic:page
npm run quic:browser -- --frames
```

临时 Firefox 打开 `https://localhost:3000/frames`。点击“验证会话”，依次收到 `HelloAck`、`UNKNOWN_FIELD` 和 `SERVER_BUSY`。最后一项表明合法请求已到达原型的房间接口，当前不创建房间。关闭浏览器后，用 Ctrl+C 停止其余两个服务。复验原游戏使用单独的 `npm start` 入口。详见 [S3 验收与接口](../../docs/progress/S03-阶段记录.md)。

## S2 安全传输验收

首次准备后，在仓库根目录执行 `npm run quic:s2`。命令会检查或生成隔离的证书，编译服务端和原生测试客户端，运行临时 Firefox，最后关闭自己启动的进程。该命令依赖 OpenSSL 3+。请先停止手动演示，留出以下回环端口。

| 地址 | 用途 |
|---|---|
| HTTPS 3000 / 3001 | 正常页面 / 不在白名单的页面来源 |
| UDP 4433 | 受信 CA 签发的 localhost 正常端点 |
| UDP 4434 | 另一 CA 签发的 localhost 端点 |
| UDP 4435 | 受信 CA 签发的 invalid.local 端点。浏览器仍连接 localhost |

S2 不改 S1 的证书。测试材料在 `local-data/certs/quic-s2/`，只将 `trusted/ca.pem` 导入临时 Firefox。生成后移除两份 CA 私钥。过期时移走整个 S2 目录，再运行命令。不要将测试私钥或临时目录提交到 Git。

验收脚本串行核对两次 Firefox 往返、证书拒绝、来源、路径、额外应用流和 Datagram，随后用原生客户端测会话恢复、额外 CONNECT 与只提供 AES-128 的连接。最后关闭 Rust，复查浏览器失败且未打开 WS。结果在 `artifacts/quic/S02-<UUID>/`，以进程退出码为 0 且 `evidence.jsonl` 末行包含 `"result":"passed"` 为通过。详见 [S02 阶段记录](../../docs/progress/S02-阶段记录.md)。

## S1 手动演示

`quic:server` 和 `quic:test` 优先使用当前 PATH 中的 Cargo，也会在当前子进程中追加 `CARGO_HOME/bin`（默认 `$HOME\.cargo\bin`）。若 IDE 在安装 Rust 前已打开，这两个脚本仍可运行。直接执行 `rustup`、`cargo` 等命令时，如遇路径错误，请完全退出并重开 IDE，或使用上方的 PowerShell 临时设置。

完成首次准备后，依次在三个终端执行以下命令，每个终端只运行一行。

```powershell
npm run quic:server
npm run quic:page
npm run quic:browser
```

1. 等到 Rust 打印 `event=ready`、页面服务打印 HTTPS 地址，再打开第三个终端的临时 Firefox。
2. 点击两次“发送探测”。网页显示 1001 和 1002 对应的两条记录。按 `session` 在 Rust 终端找到各自的 `accepted alpn=h3`、`received`、`sent` 和 `closed`。成功后输入框自动递增，最大值之后回到 0。
3. 仅在第一个终端按 Ctrl+C。静态页面仍可刷新，再次发送应报错或在约 5 秒超时。重新启动 Rust 后可再发新编号。若只打开默认系统浏览器，开发 CA 可能不受信任，请使用上述独立测试浏览器。
4. 关闭测试窗口，然后在其余服务终端按 Ctrl+C。需要再次采集时运行 `npm run quic:test`。

## 证书与清理

- [签发工具](../../server/security/quic-certs.mjs) 在未跟踪的 `local-data/certs/quic/` 生成 `ca.pem`、`server.pem`、`server-key.pem`。开发根有效期 60 天，叶证书 30 天，SAN 仅为 DNS localhost。CA 私钥在签发后删除。原型两端分别加载相同的本地叶证书与私钥，页面服务不暴露证书目录。
- [浏览器启动器](firefox.mjs) 通过 Playwright Firefox 的进程级策略文件，使用 [Mozilla Certificates.Install](https://mozilla.github.io/policy-templates/#certificates--install) 将该 CA 公共证书导入临时配置。Firefox 默认可能在发现第三方根时停用 HTTP/3，故仅该测试进程设置 `network.http.http3.disable_when_third_party_roots_found=false`。参见 [Firefox 首选项定义](https://github.com/mozilla-firefox/firefox/blob/main/modules/libpref/init/StaticPrefList.yaml)。证书链、有效期和名称验证保持开启，不使用忽略证书错误或指纹替代验证。测试窗口仅用于本原型。
- 浏览器退出后 Playwright 清理临时配置，启动器移除临时策略文件。无需向 Windows 导入或移除证书。保留本地文件便于复跑。停服后可清理本项目生成的上述三个文件与空目录。过期时先移走旧目录再重新签发。不要把旧私钥放进仓库、报告或压缩包。
- `SEC_ERROR_UNKNOWN_ISSUER` 在不导入 CA 的 HTTPS 对照中符合预期。正常测试若也出现，检查 Firefox 安装路径、证书有效期和策略加载。若 HTTPS 可用但无法收发，先看 Rust 是否打印 `ready`，再查 IPv4/IPv6 回环、Origin、HTTP/3 协商及流结束。不要把通用网络失败归因为证书错误。

## 验收与证据

[验证脚本](verify.mjs) 每轮将 `browser.jsonl`、`rust.jsonl`、桌面、窄屏和停服截图写入 `artifacts/quic/S01-<UUID>/`。同一轮中使用进程号与会话号区分重启前后的会话，用发送编号关联浏览器。末行 `result=passed` 表示全部断言和端口重绑完成。中途失败的目录保留用于排查。仅上传经过检查的脱敏摘录。

刷新与中途停服使用额外的真实空闲会话，避免正常回包太快导致测试没有覆盖中断。未收到关闭信号时由 Rust 的 5 秒总期限兜底。网页显示的耗时包含建连、读写及比对，不用于正式性能统计。未导入 CA 的负对照仅测 HTTPS 页面，S2 另测游戏端点错误 CA 和 SAN。

更多结果见 [S01 阶段记录](../../docs/progress/S01-阶段记录.md)。正式游戏页面仍由 D 统一接入。
