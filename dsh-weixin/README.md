# dsh-weixin — 微信 IM 套件（DSH 生态）

> 状态：**设计定稿待实现**（2026-12-01）。本目录是产品根：设计文档、插件包、安装与测试资产都放这里。
> 定位：把「个人微信」变成 dsh 的一个**一等会话入口**——手机微信里发消息，dsh 用完整工具链干活，结果流式回微信；
> 定时任务/主动通知也能推到微信。参考了 Octop 微信端的工程取舍，但按 dsh 的会话与插件模型重做。

## 一句话边界

- **是**：dsh 的微信**遥控器 + 通知出口**。单聊、单人（绑定者本人），走腾讯官方 iLink（微信 ClawBot）通道。
- **不是**：微信客户端、微信群助手、代你收发好友消息、公众号/客服。
- 原因：iLink 的 bot 是**独立身份**（`xxx@im.bot`），以联系人形式出现在微信里；不接管个人号、读不到历史聊天、不能进群。

## 产品形态

```
 iPhone 微信  ──►  微信 iLink 服务器  ──长轮询──►  dsh-weixin 插件（dsh web 进程内）
                                                   ├─ 账号/游标/context_token 持久化
                                                   ├─ peer ⇄ dsh Session 桥（ctx.agents）
                                                   ├─ 工具面 wechat_send_text / send_media / list_chats / status
                                                   ├─ 通知服务（定时任务 / 回合结束 / 错误）
                                                   ├─ 审批应答器（危险操作回微信二次确认）
                                                   └─ 设置页（Settings → 微信：扫码、白名单、模型、限流、日志）
```

- **不引入独立 gateway 进程**：长轮询跑在 dsh 插件里，与 dsh 的 session/agent/approval/settings 同一进程，真正做到「和 dsh 会话机制有机结合」。
- **不使用 MCP 作为主形态**：MCP 是「agent 拉、server 答」的工具面，无法把微信入站消息变成 dsh 回合；本套件以原生插件 + 原生工具 + 原生设置页交付。（若后续需要给别的 agent 用，可再加可选的 MCP 面，不进 v1。）
- **协议层独立成包**：vendored 自腾讯 MIT 包 `@tencent-weixin/openclaw-weixin` 的协议实现（仅 `node:crypto` 等依赖），避免重复踩 `context_token` / AES / CDN / `-14` 的坑。

## 目录

```
dsh-weixin/
├── README.md                 # 本文件：产品定义与边界
├── docs/
│   ├── 001-design.md         # 架构、会话桥、流式、上下文、命令、通知、设置页
│   ├── 002-ilink-protocol.md # iLink 协议笔记（已验证字段 + 坑 + 待实测）
│   ├── 003-security.md       # 公开仓库产品的威胁模型与安全基线
│   ├── 004-plan.md           # 里程碑 / issue 拆分 / 验收标准
│   └── 005-inbound.md        # 入站归一化、媒体落盘、去重与游标契约（issue 03）
├── packages/dsh-weixin/      # 单一插件包（host + client 入口）
│   ├── src/protocol/         # iLink 协议层（登录/长轮询/收发/媒体/typing）
│   ├── src/inbound/          # 入站归一化 + 媒体下载/解密/落盘
│   ├── src/bridge/           # peer ⇄ dsh session
│   ├── src/outbound/         # 切分/节流/typing/重试/待送达
│   ├── src/{tools,approval,notify}/  # 工具面 / 审批 / 通知
│   └── client/               # 设置页（Settings → 微信）
└── install/                  # 安装脚本、ecosystem 清单条目、install-weixin 技能
```

## 已拍板的范围（2026-12-01）

| 维度 | 决定 |
|---|---|
| 场景 | 单人、单聊；不做群（iLink 不支持，群入口另立企业微信需求） |
| 通道 | 仅 iLink（微信 ClawBot），官方、合法、无封号风险 |
| 会话 | 每个微信 peer 一个**专有 dsh session**，沿用 dsh 上下文/压缩机制 |
| 回复 | 流式（需要实测节流与限流，见 002） |
| 媒体 | 文本 + 图片 + 文件必须；语音出站待实测（silk 编码），失败降级文本 |
| 通知 | 定时任务 + 主动推送；受 iLink 24h 窗口限制，必须显式呈现失败 |
| 安全 | 公开产品级：默认仅绑定者本人、白名单、危险操作微信二次确认、限流、脱敏 |
| 交付 | 根目录专属文件夹（本目录）；DSH 原生插件，非 MCP 主形态 |

## 安装

- 手动：`node dsh-weixin/install/install.mjs`（bundle 写入 profile + `pnpm`/`npm` install，幂等，可 `--uninstall`）。
- launcher：`dsh-weixin/install.ps1` 是 `dsh-launcher` 的包入口（薄包装调上面的 install.mjs），清单见 `dsh-launcher/ecosystem.json` 的 `dsh-weixin` 条目；`launcher pull` 会按 sha256 校验后执行它。

## 进度

- [x] 调研：iLink 协议、Octop 微信端、dsh 侧 MCP/会话/审批/设置页 seam
- [x] 设计：本目录四份文档
- [x] 里程碑与 issue（GitHub：M9 + #66–#79）
- [x] 实现（11 个 issue 全部合入，293+ 测试）
- [x] 安装 + 微信扫码验收（T1/T2/T3/T6/T7/T8/T10/T12 通过；T9 不支持，T4/T5/T11 未压测/未到期）
- [x] 实测反馈 #92/#93/#94：微信专用 preset `weixin`（默认 `defaultPreset`，禁提问卡片/计划模式并在提示词告知）、`/preset` 支持 info/set/reset 的 **peer 级**切换、294 单测通过
