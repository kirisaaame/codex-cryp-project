# SecureGameLink

多人合作卡牌战斗与通信安全可视化教学系统。

Web 初版由 Node.js 通过 WS/WSS 提供双人联机、AI 队友和三类安全实验。目标是浏览器经 WebTransport/HTTP/3 直连权威游戏服务端。用 Node.js 替换 Rust QUIC 端点的提议，须先按[实施计划](docs/12-QUIC原型验证到最终落地过程计划.md)独立验证。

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
