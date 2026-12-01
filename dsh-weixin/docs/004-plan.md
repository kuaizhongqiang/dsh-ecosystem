# 004 实施计划：里程碑、issue 拆分与验收

> 目标：superagent 按 issue 顺序开发，每个 issue 一个 PR；范围严格限定在 `dsh-weixin/**`（例外见 §5）。
> 设计口径见 [001-design.md](001-design.md)，协议见 [002-ilink-protocol.md](002-ilink-protocol.md)，安全见 [003-security.md](003-security.md)。

## 1. 里程碑

**M9 — dsh-weixin 微信 IM 套件**：本目录全部文档 + 12 个 issue + 真机验收。

## 2. issue 清单（按开发顺序，依赖见括号）

| # | 标题 | 依赖 | 交付物 |
|---|---|---|---|
| 01 | 协议库 `packages/ilink`（登录/长轮询/收发/媒体/typing） | — | vendored 协议层 + 单测（fixture，无网络） |
| 02 | 插件骨架与账号服务（多账号、token/游标/token 持久化、`-14` 恢复） | 01 | `packages/dsh-weixin` host 入口、state store、poller 生命周期、脱敏日志 |
| 03 | 入站解析与媒体下载（文本/图片/语音转写/文件/视频） | 02 | 归一化消息、AES 解密、落盘、大小上限 |
| 04 | 会话桥（peer↔session、agent 创建/恢复、followup、流式、/stop、空闲回收） | 02 | `SessionBridge`，复用 `ctx.agents`/`ctx.sessions` |
| 05 | 出站发送器（切分/节流/typing/占位/重试/待送达） | 01,02 | `OutboundSender`，2,000 字切分、5/60 限流、undelivered 队列 |
| 06 | 媒体出站（图片/文件/视频；语音 silk 实测） | 05 | 加密上传 + 发送；silk 实验结论回写 002 |
| 07 | 斜杠命令与自动会话管理 | 04 | `/new /stop /status /model /preset /notify /help`；自动换新策略 |
| 08 | 工具面（`wechat_send_text/send_media/list_chats/status`） | 05,06 | 原生工具 + 出站白名单/路径校验 |
| 09 | 设置页（连接/二维码/行为/安全/通知/诊断） | 02,07 | Client 插件 `settings.section: weixin` + Remote 命名空间 |
| 10 | 审批应答器（危险操作微信二次确认） | 04,05 | `approval/request` answerer，一次性 code，60s 超时 fail closed |
| 11 | 通知服务（回合结束/错误/定时任务接入 + 24h 窗口） | 05,07 | `NotifyService`，`undeliverable` 处理，schedule 用法文档 |
| 12 | 安装/发布/技能/文档收口 | 全部 | `install/`、`ecosystem.json`、`install-weixin` 技能、README、WORKLOG |

## 3. 每个 issue 的完成定义（DoD）

1. 代码 + 单测（协议/解析/切分/命令/限流必须有 fixture 测试，测试不联网）。
2. `pnpm typecheck` 与 `pnpm test` 通过（包内）。
3. 无 `console.log` 泄露 token；所有日志过 redactor（单测覆盖）。
4. 在 issue 评论里贴：改动文件清单、测试命令与输出摘要、遗留项。
5. 不修改 `dsh-weixin/**` 之外的文件（§5 例外需在 PR 说明里单列）。
6. PR 描述链接本 issue 与对应设计文档小节。

## 4. 真机验收（issue 12，需要 owner 扫码）

按 [002-ilink-protocol.md](002-ilink-protocol.md) §7 的 T1–T12（含 T2b 工具进度气泡）逐项执行；每项记录「通过/失败/现象」，失败的写清错误码并给出降级方案。验收通过后把结论回写 002 的实测表 + 本文件附录。

## 5. 范围红线

- 允许新增/修改：`dsh-weixin/**`。
- 允许的最小外围改动（每次单独在 PR 说明）：`dsh-launcher/ecosystem.json` 增加插件条目、`docs/WORKLOG.md` 追加记录、根 `README.md` 组件表加一行。
- **禁止**：改 `deepseek-harness/**`（含 node_modules）、改 `dsh-plugins/plugins/**` 其他插件、改 `docs/RELEASING.md`、改 CI workflow、改 `.gitignore` 全局规则、动 `stock-*`/`agent-memory` 代码。
- 需要的上游 seam 不存在时：在 issue 里记录「seam / 报错 / 期望 / 临时替代」，不要自行 monkey-patch。

## 6. 风险与前置

- `ctx.agents.create` 挂 preset 的具体写法未在文档中给全 → issue 04 先写一个最小 spike（在本目录 `packages/dsh-weixin/spike/`），跑通「创建→followup→stream→cancel」再正式实现；spike 不发布。
- 设置页 Remote 命名空间注册方式随 dsh 版本可能变化 → issue 09 先按 `ctx.remote`/`ctx.slots` 现有文档实现，失败则降级为 Host 工具 + 轮询。
- iLink 出站语音（silk）未知 → issue 06 先实测，失败即降级并在 002 记录。
