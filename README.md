# SecureGameLink

多人合作卡牌战斗与通信安全可视化教学系统。

当前已实现本机 Web 初版：Node.js 权威服务端、浏览器卡牌桌面、双窗口联机、AI 队友和三类安全实验。原有 Rust/Bevy/QUIC 桌面方案继续保留为后续实现设计。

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

## 设计文档

- [需求分析 v2.2](SecureGameLink_需求分析.md)
- [软件工程文档入口](docs/README.md)

继续实现时建议依次阅读总体架构、领域规则、接口协议和测试设计；遇到设计取舍时查阅决策记录。需求分析是需求基线，设计新增数值、错误码和生命周期约定是实施基线。Web 版与原桌面设计的差异统一记录在第 11 章。
