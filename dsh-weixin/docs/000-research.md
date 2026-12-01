# 微信 IM 接入 DSH：调研与方案草案

> 状态：**草案（未提交）**，用于 2026-12-01 讨论；结论未定，先对齐事实与形态。
> 范围：是否/如何为 dsh 生态增加「系统性微信 IM 能力」。参考 Octop 的微信端实现。

## 0. 结论先行

1. **值得做，但不要做成「纯 MCP」**。MCP 是「agent 拉、server 答」的工具面，服务端无法可靠地「叫醒」agent 开一个回合。微信消息要能驱动 dsh 干活，必须有一个**常驻 gateway** 持有长连接，收到消息后主动开回合。
2. 正确的产品定位不是「微信 IM 客户端」，而是**「手机上的 dsh 遥控器」**：iLink 的 bot 是独立身份（`xxx@im.bot`），以微信联系人形式出现，**不接管你的个人号、读不到你与好友的聊天、也不能替你发消息**。
3. 所以形态建议是**两层**：
   - **工具面（MCP）**：`mcp__weixin__*`，给 agent「主动发消息 / 发文件 / 查会话 / 查状态」；
   - **渠道面（gateway）**：常驻进程做 iLink 长轮询 → 驱动 dsh 回合 → 把回答发回微信。
4. 微信侧**有官方合法通道**（iLink / 微信 ClawBot，腾讯 MIT 开源实现），无需企业资质、无封号风险；但它**只有单聊、没有群、没有历史消息 API、主动推送受 24h 窗口限制**。群/团队场景只能靠企业微信智能机器人。
5. 生态侧的交付形态建议与 `ue-mcp` 同构：**`mcp-client` row + 监督器 row + install.ps1 + install-* 技能**，gateway 作为独立进程由 dsh 托管。

## 1. 微信侧：iLink / 微信 ClawBot（官方）

| 项 | 事实 |
|---|---|
| 入口 | `https://ilinkai.weixin.qq.com`，HTTP/JSON，无需 SDK |
| 官方实现 | npm `@tencent-weixin/openclaw-weixin`（作者 Tencent，MIT，v2.4.10 / 2026-10-10；GitHub [Tencent/openclaw-weixin](https://github.com/Tencent/openclaw-weixin)） |
| 登录 | `GET /ilink/bot/get_bot_qrcode?bot_type=3` → 轮询 `get_qrcode_status` → 得 `bot_token` + `baseurl`；微信扫码确认 |
| 鉴权头 | `AuthorizationType: ilink_bot_token`、`Authorization: Bearer <token>`、`X-WECHAT-UIN: base64(uint32 随机)` |
| 收消息 | `POST /ilink/bot/getupdates` 长轮询（约 35s），游标 `get_updates_buf` 必须持久化，否则重复/漏 |
| 发消息 | `POST /ilink/bot/sendmessage`，**必须回带入站消息的 `context_token`** 才会进同一对话窗 |
| 媒体 | `getuploadurl` 拿 CDN 预签名 → PUT；媒体 **AES-128-ECB** 加解密；item type：1 文本 / 2 图片 / 3 语音（带转写）/ 4 文件 / 5 视频 |
| 状态 | `getconfig` 取 `typing_ticket` → `sendtyping`；`notifyStart/notifyStop` |
| 会话能力 | **仅单聊**（官方插件 `capabilities.chatTypes: ["direct"]`）；无群、不能被他人添加、无历史消息 API |
| 主动推送 | 客服式窗口：用户最后发言后 24h 内可回复；超窗消息被丢弃（社区实测另有条数上限）。**不能当「随时通知」用** |
| 错误 | `-14` token 失效 → 需重新扫码（降级：暂停轮询 + 告警）；`-2` 鉴权失败 |
| 合规 | 有《微信ClawBot功能使用条款》：腾讯仅作通道、不存内容、不提供 AI；保留限速/拦截/终止权。禁止绕过技术保护措施（如保活脚本破 24h 窗口） |

**推论**：iLink 适合「我（本人）在手机上随时唤起我的 dsh」；不适合群助手、对外客服、替本人收发微信。

其他「像 IM 但不是 IM」的官方通道（对话开放平台 / 微信客服 / 公众号客服 / 小程序客服）都是**被动应答 + 48h/5 条窗口 + 需认证主体**，不提供 agent 自由收发能力，故不作为本需求的候选。

## 2. Octop 的微信端：拆解与可抄清单

参考实现：本机 `~/.octop/venv/.../octop_gateway/`（Python），其开源版为 [TencentCloud/octop-gateway](https://github.com/TencentCloud/octop-gateway)（MIT，统一 `BaseChannel`，接 10 个平台）。

### 2.1 分层

```
ChannelManager（注册/队列/每通道 worker/会话锁/同会话合并/中断/主动 push）
  └─ BaseChannel（约束、去抖、typing、媒体、入站策略、去重）
       └─ WeixinChannel（iLink 长轮询、parse、媒体解密、切分、限流、占位、token 缓存）
```

### 2.2 值得直接照抄的工程细节

| 细节 | 做法 | 对 DSH 的价值 |
|---|---|---|
| 约束表 | `reply_timeout / send_rate_limit / typing_keepalive / timeout_strategy`；微信侧 `5 条/60s`、无硬超时 | 微信限流未知，保守取值+可配 |
| 首响保活 | 4s 内没出字就发「⏳ 思考中…」占位气泡 | 长任务体验 |
| 文本切分 | 2000 字上限，按段落→换行→空格切 | 长回答必然要切 |
| `context_token` | 按（账号, 用户）缓存 + 落盘；发送返回新 token 则刷新 | 重启后仍能主动回 |
| 游标 | `get_updates_buf` 落盘 | 断电/重启不重放 |
| `-14` 处理 | 暂停 5 分钟、状态置「已断开」，等重新扫码 | 不空转打爆接口 |
| 媒体 | 入站：CDN 下载 + AES 解密 + 落盘/载体；出站：加密 + 预签名上传 | 图片/文件双向 |
| 同会话合并 | 处理中同用户的追加消息合并成一轮（drain），不并发 | 避免多回合打架 + 省预算 |
| 中断 | `/stop` 打断当前回合 | 长任务可控 |
| 主动 push | `push_text / push_content / push_to_all` 是一等 API | agent 主动通知 |
| 表格/富文本 | Markdown 表格降级为纯文本 | 微信不渲染表格 |

### 2.3 它没解决 / 不适用的地方

- 无 MCP 面（工具只给自家 agent 用）；
- Python/aiohttp 栈，与 dsh（Node/TS）不同构；
- 会话绑定是 Octop 自己的 thread 模型，跟 dsh session 无关；
- 凭据存 Octop 自有目录，未接 dsh 的 credentials seam。

## 3. DSH 侧现状（本机 0.2.3-alpha.3）

### 3.1 MCP 能做什么、不能做什么

- `mcp-client`：stdio / streamable-http，工具名 `mcp__<server>__<tool>`，支持 resources、server instructions；**不支持 MCP prompt 模板**。
- `mcp-resources`：**明确不支持 resource 订阅与更新通知**（要更新得再调用 list/read）。
- 结论：**MCP 没有「服务端主动触发 agent 回合」的能力**。任何「IM MCP」如果只做工具，就只能是「agent 想发时才发」，收消息必须另配轮询/渠道。

### 3.2 官方 IM 连接器是什么形态

`packages/connector/`：Feishu → `lark-cli`、WeCom → `wecom-cli`、DingTalk → `dws`，都是 **CLI + skills + 账号授权页**，不是 MCP。上游对 IM 的选择是「给 agent 一把 CLI 工具」，不做「渠道托管」。
→ 这反过来说明：DSH 目前**没有 channel（入站会话）这一层**，我们做「渠道面」属于补缺，而不是重复。

### 3.3 外部程序驱动 DSH 的三条缝

| 缝 | 形态 | 适合 |
|---|---|---|
| ACP | `dsh --profile acp`，JSON-RPC stdio；create/resume/list/close session，prompt（文本/图片），语义化流式 update，权限应答，cancel | **gateway 首选**：官方自动化协议、有流式、有权限 |
| dsh-cli | `dshcli serve` 本机 HTTP + token；`task.run`（可带 `sessionId`）、`task.run_async`、`session.*` | 快速验证、脚本化 |
| 进程内插件 | `ctx.agents.create()` / `ctx.sessions` / `ctx.subagents` | 未来做「原生 channel 插件」 |

### 3.4 生态插件范式

`dsh-plugins/plugins/ue-mcp-dsh-plugin` 已给出「托管一个外部 MCP 服务」的标准形：`mcp-client` row（streamable-http）+ `supervisor` row（探活、按需拉起、写日志）+ `install.ps1` + `install-ue-mcp` 技能。微信 gateway 可完全套用。

## 4. 候选架构

| | A 纯 MCP server | **B gateway + 双面（推荐）** | C 原生 channel 插件 | D 复用 OpenClaw 微信插件 |
|---|---|---|---|---|
| 出站（agent 主动发） | ✅ | ✅ | ✅ | ✅ |
| 入站（微信消息驱动回合） | ❌ 只能靠定时轮询工具 | ✅ 长轮询 → ACP/dshcli | ✅ 进程内注入 | ✅ |
| 会话/记忆 | 与 dsh 会话无关 | 每 peer 映射持久 session | 最一体（GUI 可见、流式、审批） | 两套生态，不通 |
| 流式/typing/中断 | ❌ | ✅（ACP update / typing / cancel） | ✅ 最自然 | 取决于 openclaw |
| 工期 | 1–2 人日 | MVP 1–2 周；可用 3–4 周 | 4–6 周 | ≈1 天（验证用） |
| 风险 | 功能残废 | 中（多一个进程、要维护） | 高（吃 DSH 内部 API、随上游漂移） | 低但耦合，不可作长期 |
| 建议 | 只作为 B 的工具面 | **v1 主线** | 等上游有 channel seam 再演进 | 只做 PoC 对照 |

### 4.1 推荐形态（B）

新组件（暂名 `dsh-weixin`，L3.5 渠道层，与 `dsh-cli` 并列）分三块：

1. **协议层**：vendor 腾讯 MIT 包的协议部分（`api/`、`cdn/`、`auth/login-qr`、`media/`，依赖仅 `node:crypto` 等），避免自己踩 `context_token`/AES/CDN/`-14` 的坑；仅 `accounts`/`state-dir` 需要用自己的存储替换。
2. **gateway 进程**（Node/TS）：
   - 南向：多账号长轮询、游标/`context_token` 落盘、媒体双向、typing、限流（默认 5/60s）、去重、同会话合并、`/stop`；
   - 东向-1：**streamable-http MCP server**（`mcp__weixin__*`：`send_text` / `send_media` / `list_chats` / `status` / `login_qr`）；
   - 东向-2：**入站驱动**——按 peer 映射到持久 dsh session（ACP `session/new|resume` + `prompt`），收流式 update → 节流发微信；超时/失败降级为占位 + 错误气泡。
3. **dsh 插件包装**：`mcp-client` row + `supervisor` row（探活、拉起、日志）+ `install.ps1` + `install-weixin` 技能 + 账号/二维码页（可选，先 CLI 打印链接）。

### 4.2 建议分期

- **P0（1–2 天）**：裸协议脚本跑通「扫码 → 收文本 → 打印 → 发回」，验证账号与网络。
- **P1（1 周）**：gateway + MCP 工具面 + ACP 入站（文本），单账号，白名单只有本人。
- **P2（1–2 周）**：媒体双向、typing、切分、限流、去重、`/stop`、多账号、崩溃恢复、四段日志。
- **P3（按需）**：主动推送（24h 窗口内）、定时早报（配合 dsh schedule）、GUI 配置页、企业微信智能机器人作为群入口。

## 5. 需要拍板的问题

1. **场景**：只服务「本人手机遥控 dsh」（单聊够），还是要群/多人（→ iLink 不支持，得企业微信智能机器人，另立需求）？
2. **大脑**：微信进来的消息应该进**同一个 web 会话/persona**，还是**独立 headless 会话**（共享 `~/.dsh` 的记忆/技能/工具）？前者要碰 UI 层协议，后者用 ACP 即可。默认建议后者。
3. **安全边界**：谁能给 bot 发消息就能驱动本机工具。是否默认「仅绑定者本人 + 白名单」？危险操作是否要求回微信二次确认（审批）？预算/步数上限？
4. **回复形态**：整段回（简单、省限流）还是流式续写（体验好，需要节流合并）？
5. **媒体**：v1 是否要图片/语音/文件？（入站图片给模型、出站发报告/图表）
6. **交付形态**：作为 `dsh-plugins` 新插件包（推荐，跟 ue-mcp 同构），还是伞仓独立组件目录？

## 6. 风险清单

- **合规**：腾讯保留限速/拦截/终止权，条款禁止绕过技术保护措施（如保活脚本）；不要把关键业务完全押在 iLink 上。
- **安全（最大）**：bot 背后是本机全工具权限的 agent。提示注入、越权读写、外泄数据都真实存在。必须有：默认仅本人、白名单、危险工具审批、`/stop`、会话隔离、预算上限。
- **限流未知**：官方未公开；保守按 5 条/60s，长回答必须合并切分。
- **无历史 API**：只能靠游标；游标/token 持久化失败 = 重放或漏消息。
- **`-14` 需重扫**：必须有告警与「只收不发/暂停」降级路径。
- **上游漂移**：协议随腾讯版本演进（2.x → 3.0 beta）；锁定版本 + 兼容层。

## 7. 参考资料

- 协议与官方包：[Tencent/openclaw-weixin](https://github.com/Tencent/openclaw-weixin)、npm `@tencent-weixin/openclaw-weixin`（本机 `npm pack` 2.4.10 已核）
- 第三方协议解析：[cc-weixin/weixin-bot-api.md](https://github.com/hao-ji-xing/cc-weixin/blob/main/weixin-bot-api.md)
- 通道框架：[TencentCloud/octop-gateway](https://github.com/TencentCloud/octop-gateway)、[TencentCloud/Octop](https://github.com/TencentCloud/Octop)
- DSH 相关：`packages/mcp/mcp-client`、`packages/mcp/mcp-resources`、`packages/acp/acp`、`packages/connector/wecom`、本仓 `dsh-cli/README.md`
- 企业微信官方：[wecom-cli](https://github.com/WecomTeam/wecom-cli)、[智能机器人接收消息](https://developer.work.weixin.qq.com/document/path/100719)
- 企微社区 MCP（只能发不能收）：[loonghao/wecom-bot-mcp-server](https://github.com/loonghao/wecom-bot-mcp-server)
