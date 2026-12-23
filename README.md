# SecureGameLink

多人合作卡牌战斗与通信安全可视化教学系统。

当前 Web 初版支持 Node.js 服务端裁决、双窗口联机、AI 队友和三类安全实验。[独立原型](prototypes/quic-echo/README.md)已验证浏览器通过 WebTransport 和 HTTP/3 直连 Rust，使用 v1 应用帧收发消息。游戏仍走 WS/WSS，Bevy 桌面客户端留作扩展。

新组员请先阅读[项目交接与四人分工](docs/13-项目交接与四人分工.md)，了解当前进度、各自的首项任务、运行方法和联调标准。

## 启动 Web Demo

需要 Node.js 22+ 和 OpenSSL（可用 `openssl version` 检查）。在本目录执行：

```powershell
npm ci
npm start
```

打开 [http://127.0.0.1:3000](http://127.0.0.1:3000)，点击「快速体验」与 AI 队友战斗；也可使用「双人联机」创建房间并邀请第二个浏览器窗口。

默认 HTTP/WS 仅限回环网络，**没有链路加密**。证书实验由独立的真实 Node TLS 验证探针执行，界面明确标记执行位置。QUIC 与内部密码过程仍是教学示意；可选 HTTPS/WSS 配置见运行指南。

- [Web 运行与操作指南](web/README.md)
- [Web 适配设计、实现范围及验证记录](docs/11-Web初版适配与验证.md)
- [后续 QUIC 原型到最终程序的过程计划](docs/12-QUIC原型验证到最终落地过程计划.md)
- [S1 运行与复验](prototypes/quic-echo/README.md) · [S1 阶段记录](docs/progress/S01-阶段记录.md)。原型和 Web Demo 共用 TCP 3000，请分开运行。
- [S2 安全传输验收](docs/progress/S02-阶段记录.md)。完成原型首次准备后执行 `npm run quic:s2`，验证证书、握手、UDP 收发和连接限制。
- [S3 应用帧与会话验收](docs/progress/S03-阶段记录.md)。执行 `npm run quic:s3` 验证 v1 Hello、连续回执、错误处理与停服行为。游戏房间仍由 Node 提供。

```powershell
npm test
npm run test:e2e
```

浏览器测试优先使用本机 Chrome/Edge，可用 `CHROME_PATH` 指定浏览器；没有可用浏览器时先执行 `npx playwright install chromium`。

## 协作入口

| 负责人 | 主要目录 | 负责内容 |
|---|---|---|
| A | [protocol](protocol)、[tests](tests) | 消息格式、样例、集成验收 |
| B | [server/transport](server/transport)、[server/security](server/security)、[web/transport](web/transport) | 连接、传输、证书 |
| C | [server/game](server/game)、[server/room](server/room)、[shared](shared) | 规则、房间、卡牌 |
| D | [web/public](web/public)、[web/game](web/game)、[web/visualization](web/visualization) | 界面、对局交互、验证动画 |

按任务从最新 `main` 建分支，提交合并请求时写明改动、验证命令和结果。目标范围见[需求分析](SecureGameLink_需求分析.md)，设计与验收见[文档索引](docs/README.md)。
