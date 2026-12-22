# S1 浏览器与 Rust 的 QUIC 往返原型

本原型独立于 Node 游戏。浏览器访问 `https://localhost:3000`，用 WebTransport 直连 Rust 的 `https://localhost:4433/game`。Node 只提供 HTTPS 静态文件。每次点击创建一个新会话和一条双向流，发出 4 字节大端无符号编号并关闭写端。Rust 读满、确认流结束并回送同一编号。浏览器校验长度、编号和流结束后关闭会话。没有 WS、房间、Hello 或 JSON 帧。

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

## 手动演示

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

更多结果见 [S01 阶段记录](../../docs/progress/S01-阶段记录.md)。S3 将改为 v1 Hello 与长度前缀 JSON 帧，游戏页面仍由 D 统一接入。
