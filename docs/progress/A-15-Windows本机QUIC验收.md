# A-15 · Windows 本机 QUIC 启动与验收

2026-12-30。源码基线为 [main 的 bc23c27](https://github.com/kirisaaame/ecnu-cryp-project/commit/bc23c27ae15eacfa73d66a3e196fbbc49bc59224)。本轮增加本机入口和 A 的验收工具，游戏、传输和聊天模块沿用该基线。候选包的源码提交以包内 `BUILD.txt` 为准。

## 打开候选包

1. 在 Windows x64 上把整个 ZIP 解压到个人可写的短路径。需要 Node.js 22 以上、Python 3 和 OpenSSL 3。实测为 Windows 11 22631、Node.js 24.15.0、Python 3.11.5、OpenSSL 3.0.16、Playwright 1.56.1 自带的 Firefox 142.0.1。包内包含项目依赖、Firefox、Release 房间和聊天 Wasm，运行时不需要 Cargo。
2. 双击根目录的 [启动本机QUIC.cmd](../../启动本机QUIC.cmd)。第一次会生成本机证书。保留命令行窗口，等待两个独立的 Firefox 页面打开。顶部应显示「本机 QUIC」。只想和 AI 对战时，关掉其中一个窗口，在另一个点「快速体验」。
3. 想演示双人聊天时，在首个窗口点「双人联机」，勾选「启用战术通讯」并建房。另一个窗口同样勾选，选择加入并填写本次房间 ID。双方准备后由房主开战。双方同意聊天并核对指纹后，试发消息、出牌、导出、通关和重开。重开时确认旧聊天已清空。
4. 关闭两个演示窗口，或在命令行按 Ctrl+C。看到退出提示后可重新启动。该入口只监听本机，没有改动 Windows 防火墙或系统证书库。跨电脑联机仍用[专用入口](../README.md#选择入口)。
5. 无需双人配合的自动检查可以在解压目录的 PowerShell 中执行 `& '.\启动本机QUIC.cmd' --check`。先关闭已开的演示。检查会临时占用本机 TCP 3000 和 UDP 4433，自动开启无头浏览器，验证冲突处理、单人、双人、聊天、通关、重开和退出。

独立的[启动单人练习.cmd](../../启动单人练习.cmd)适合演示重复出牌、伪报数值、证书错误和四步判定动画。它使用本机 WS。正式 QUIC 入口不自动切换到该模式。

## 证书与故障处理

| 现象 | 检查与处理 |
|---|---|
| 没有打开页面 | 在解压目录打开终端运行启动脚本。确认 `node --version`、`python --version`、`openssl version`，检查压缩包是否完整解压。脚本支持现有的 Anaconda、用户级 Python 和 Git for Windows 的 OpenSSL。非标准安装可给本次终端指定 `SGL_DESKTOP_PYTHON`、`OPENSSL_PATH` 两个程序的绝对路径 |
| 证书不可用 | 先检查时钟、目录写权限和 OpenSSL。程序检查有效期、签名、密钥配对和 `DNS:localhost`。过期或损坏时先关闭服务，将自己解压目录内的 `local-data/certs/quic` 移到受保护的备份位置，重新启动，在控制台核对新 CA 指纹。备份含服务端私钥，不能随包外发 |
| 端口占用或连接失败 | 确认 TCP 3000、UDP 4433 的 IPv4 和 IPv6 回环可用。只关闭自己启动的旧演示。页面用 `https://localhost:3000`，游戏用 `https://localhost:4433/game`，聊天用 `/game-chat`。不要换成 IP 地址。检查浏览器是否支持 WebTransport，检查本机安全软件是否重签证书 |
| 日志不完整 | 检查 `local-data/desktop` 的权限和剩余空间。保留异常运行目录，排查后整次复跑。日志缺失、服务异常退出和未确认的回收均不能算验证通过 |

签发完成后删除 CA 私钥。仅为本次 Firefox 临时配置导入项目公共 CA，启用正常的证书链和主机名校验。退出时关闭浏览器并移除临时配置。卸载时先关服务，保留需要的脱敏导出，再删除自己解压的目录。没有系统级根证书要卸载。

每次启动写入独立的 `local-data/desktop/desk-<UUID>/events.jsonl`，只含运行别名、序号、固定事件名和相对毫秒数。轮转时保留最近 19 份已结束的记录及最近 24 小时内的记录。仅清理专用目录中名称和结束标记一致的单文件记录。实验、性能原始样本及用户导出另存。启动记录只证明进程阶段，对局与聊天证据通过页面「导出」查看。

## 从源码复现

使用仓库锁文件和 Rust 工具链。系统需装有 `wasm32-unknown-unknown` 标准库、与聊天锁文件匹配的 `wasm-bindgen` 命令行工具和上述运行依赖。完成首次安装后可以离线运行。

```powershell
npm ci
npm run lan:setup
cargo build --release --locked --bin sgl-room
npm run chat-noise:build
& '.\启动本机QUIC.cmd' --check
```

从干净 Git 提交打包时用 PowerShell 7.4 以上运行 `./tests/a-acceptance/package-windows.ps1`。脚本使用已缓存的 npm、Rust 元数据和项目 Firefox。预先用 Rust 的 `--remap-path-prefix` 映射本机源码路径和 Cargo 缓存路径。也可通过 `-Target` 指向单独构建的目录，其中应有 `release/sgl-room.exe` 和 `b19/pkg`。脚本从 Git 导出源码，只复制指定构建产物。压缩包不带项目证书、房间码、个人浏览器资料和日志。

页面使用系统字体和项目内的 `mark.svg`、`sentinel.svg` 等本地资源。包内的 `SHA256SUMS.txt` 用于核对文件完整性，不提供发布者签名。npm 许可随依赖保留，Rust 依赖信息见 `notices/rust.json`，Firefox 许可可在 `about:license` 查看。依赖清单包含构建和测试依赖。

## 本轮结果与限制

| 检查范围 | 实际结果 |
|---|---|
| 干净副本 | 离线安装 npm 依赖，从锁文件重建 Rust Release 和聊天 Wasm，OpenSSL 用 localhost 验证通过。Rust 1.100.1，格式和严格 Clippy 通过 |
| 基线回归 | Node 312/312，Playwright 48/48，四条导出轨迹与基线一致。Rust 工作区 125 项常规测试通过，另单跑并通过保活和空闲超时两项，A 验收工具自测 28 项通过，聊天 Wasm 工程另有 1 项原生向量测试通过 |
| 证书对照 | 临时 Firefox 3/3，分别覆盖未信任拒绝、信任后加载 HTTPS 页面和使用 IP 地址被拒。原生 QUIC 的信任对照和 500 次不受信任拒绝记录见 [A-14](A-14-性能采样准备.md#5-独立证书采样) |
| 本机聊天与实验 | 11 组双窗口聊天用例、4 组回环入房用例、AI 出牌、6 组实验输入和 10 个图解入口通过。未重做实体双机 |
| 新入口 | 两种端口占用时原服务仍保有端口。AI 对战和双窗口聊天可出牌，双方看到 REV 6。已验证导出、消息交付、合作胜利、重开、关闭及双栈端口复用，日志截断会报错。补测缺少证书时拒绝启动、父进程提前退出、重启及模拟 SIGINT 后的正常回收 |
| Node 静态 HTTPS | 12 月 30 日两种回环地址都返回 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`，收到的叶证书与签发者均不匹配。2027 年 1 月 1 日在本机重跑 `node tests/static-https.mjs`，`127.0.0.1` 和 `::1` 均返回 `OK`，叶证书和签发者都匹配。全程启用校验，先前差异的原因仍待核对 |

2027 年 1 月 1 日使用候选包的 Release 房间复测。Node 常规用例通过 312/312，A 的验收和采样用例通过 48/48，Firefox 证书对照通过 3/3。`启动本机QUIC.cmd --check` 通过，覆盖端口占用、AI、双窗口聊天与通关、重开和退出回收。这个候选包没有启用计时。需要测量服务端出牌时延时，按 [A-14](A-14-性能采样准备.md#7-tc-m01-服务端出牌计时) 单独构建。

最初的候选版在模拟 Ctrl+C 时由 Playwright 提前结束进程，缺少日志末尾记录。现改由启动器处理信号。回归会检查最后的停止事件、监听器移除和端口重绑。

本机新目录复测只能说明这台电脑上的复现情况。仍缺一整组正式 S9 数据及独立系统复现，当前按候选包交付。
