# 001 设计：dsh-weixin 通道与 DSH 的会话级集成

> 读者：实现者（superagent）。本文是**唯一设计口径**；与 issue 描述冲突时以本文为准，实现中发现本文不可行 → 在 issue 里回报，不要擅自改方向。

## 1. 定位与不可做

**做**：个人微信（iLink / 微信 ClawBot）↔ dsh 的**单人单聊通道**。

- 微信里给 bot 发一句话 → dsh 用**完整工具链**（与 web 会话同一套工具/沙箱/审批/记忆）干活 → 流式回微信。
- 定时任务、错误、回合完成可主动推到微信（受 24h 窗口限制）。
- 微信里的会话与 dsh web 的会话**同源同机制**（`ctx.sessions` 持久化、上下文、压缩），不是另建一套消息存储。

**不做**：微信群、多人、替用户本人收发消息、读微信历史、公众号/客服、MCP 主形态、独立 gateway 进程。

## 2. 进程模型

全部跑在 **dsh web 进程内的一个 Cordis 插件**里（`packages/dsh-weixin`），不新起常驻服务。

```
微信 iLink 服务器 ──HTTP 长轮询──► WeixinService（插件内）
                                     ├─ AccountStore（token/游标/context_token，0600）
                                     ├─ PerAccountPoller（每账号一个循环，可 abort）
                                     ├─ InboundParser（文本/图片/语音/文件/视频）
                                     ├─ ConversationRouter（peer、白名单、命令、排队合并）
                                     ├─ SessionBridge（ctx.agents.create/resume + followup + 流式事件）
                                     ├─ OutboundSender（切分/节流/typing/媒体/失败重试）
                                     ├─ NotifyService（回合结束/错误/定时任务）
                                     ├─ ApprovalAnswerer（危险操作微信二次确认）
                                     └─ Tools（wechat_send_text / send_media / list_chats / status）
Client 插件：Settings → 微信（账号、二维码、行为、安全、通知、诊断）
```

**为什么不是独立进程**：本需求要「和 dsh 的 session 机制有机结合」——只有同进程才能直接用 `ctx.agents` / `ctx.sessions` / approval / settings。独立进程只能走 ACP/dsh-cli，会话与审批都要转发一层。
**代价**：插件异常可能影响 host。要求：所有长轮询/网络/解析错误**必须在插件内捕获**，崩溃即 `ctx.effect` 清理并退避重启，不向上抛。

## 3. 已核实的 DSH seam（实现必须用这些，不许猜）

| 能力 | Seam | 证据 |
|---|---|---|
| 创建/恢复带完整工具组合的会话 | `ctx.agents.create({ sessionId, agentOptions, setup })` / `ctx.agents.resume(sessionId, …)`；`setup(agentCtx)` 内挂 preset 的 plugins | `packages/core/agent/README.md` §32–45、§76 |
| 投递用户消息并唤醒 | `handle.agent.followup({ ... })`；`steer()` / `inject()` 不用 | `packages/core/agent/README.md` §60 |
| 中断（/stop） | `handle.agent.cancel({ kind: 'user' })` | 同上 |
| 等待回合结束 | `handle.whenIdle()` | 同上 |
| 流式文本 | `agent/assistant-stream` 事件（start/chunk/end frames） | `packages/core/agent/README.md` §82；`agent-loop/src/agent.ts:467` |
| 会话持久化/压缩 | `ctx.sessions` + 现有 compaction 包，不自己存消息 | `packages/core/session/README.md` |
| 危险操作审批 | `approval/request` waterfall 注册 answerer；超时=拒绝（fail closed） | `packages/interaction/user-approval/README.md` |
| 设置页 | Client 插件注册 `settings.section`（id 固定 `weixin`），图标用 `settings.section.icon` | `packages/client/ui-settings/README.md` 「Filling the settings slots」 |
| 原生工具 | 插件 `ctx.tools` 注册，名称 `wechat_*` | `packages/core/tool*/README.md`（仓库既有 stock/github 插件同法） |
| 定时任务 | 复用 dsh 自带 `schedule`（`schedule_create` 等）；本插件不实现调度器 | `packages/schedule/*` |

**若某个 seam 在当前 dsh 版本（0.2.3-alpha.3）不可用**：在 issue 里写清「seam 名 / 报错 / 期望」，用最小替代方案继续，**不许改 `deepseek-harness/` 或 node_modules**。

## 4. 会话模型（核心）

### 4.1 身份映射

```
key = `${accountId}:${peerUserId}`        // peerUserId 形如 o9cq...@im.wechat
state = { sessionId, generation, presetId, sessionPreset, model?, createdAt, lastActiveAt, turns, title }
```

- `presetId` = 本 peer 对**下一次新建会话**的选择（`/preset <id>` 写入，`/preset reset` 删除）；
  `sessionPreset` = 当前映射会话**自己记录**的 preset，仅供 `/preset`、`/status` 展示。
  两者分开存：恢复/重用已有会话时只用 `sessionPreset` 重挂 preset，**绝不回写 `presetId`**，
  否则「设了 peer preset 但还没 /new 就重启」会把选择冲掉（issue #93 的实测反馈）。

- 落盘：`$DSH_HOME/weixin/state.json`（0600，只存映射与游标，**不存消息正文**）。
- 首次消息：`ctx.agents.create({ sessionId, setup: mountPreset(presetId) })` → 记录 sessionId。
- 插件重启：映射仍在；**懒恢复**——下一条消息到来时 `ctx.agents.resume(sessionId, …)`，失败（会话被删/格式迁移失败）则自动新建并在微信里告知。
- 空闲回收：agent 连续 30 分钟无往来 → `handle.dispose()`（session 保留）；不是删会话。

### 4.2 上下文

- 上下文 = dsh session 的 event log（含工具调用、审批、压缩），**不另存**。
- 系统提示/人格/工具集 = 选定的 agent preset（默认 `weixin`：本包随插件声明的微信专用 preset，人格前缀带手机通道约束、**不含提问卡片与计划模式**，工具面保留 bash/fs/web/schedule/goal/subagent 等完整执行能力，见 §12.1；可用 `/preset` 逐 peer 切到 `standard`/`ptc`/`minimal`/`cordis` 或自定义）。
  已核实的挂载方式（`packages/preset/agent-preset-registry`，`mount(ctx, id?)`）：

  ```js
  const handle = await ctx.agents.create({
    sessionId,
    setup: (agentCtx) => ctx.agentPresets.mount(agentCtx, presetId).then(() => {}),
  })
  ```

  **恢复也必须传 `setup` 重新挂载 preset**（0.2.3-alpha.3 实测：`ctx.agents.resume` 不传 `setup` 时工具集为空；
  上游 `packages/api/session-controller/src/agent.ts` 的 `resumeObserved` 也是用 `presetForSession` 的记录值重新 mount）：

  ```js
  const recorded = ctx.agentPresets.presetForSession(agent.session) // create 时为 null
  await ctx.agentPresets.mount(agentCtx, recorded ?? configuredPreset)
  ```

  配置默认值只用于新建，不覆盖会话已记录的 preset；记录值已从 roster 删除时按「恢复失败」处理。
- `cwd`：微信会话的默认工作目录是 `$DSH_HOME/weixin/workspace`（插件创建，0600 父目录），设置页可改；
  它决定 fs 工具的相对路径与 agent-memory 的 cwd 派生桶名。想用某个项目的记忆桶，就把 `cwd` 指到那个项目目录（或后续用 `/bind`）。
- 记忆：会话 `cwd` 决定 task 桶（绑定 > TASK_ID > cwd 目录名）；`/bind <task_id>` 列为 v1.1。

### 4.2.1 入站图片怎么给模型看（已核实两条路）

- **v1（默认）**：图片/文件落 `$DSH_HOME/weixin/media/...` 后，桥注入一条文本：`[图片] 已保存：<只读路径>`，
  并提示模型可用 `describe_image`（本机已装）或自身视觉工具查看；文件同理（fs 工具读）。
- **v1.1（可选增强）**：走附件服务原生附图——
  `ctx.get('attachments')` + `admitEncodedImages(store, [{data, mediaType, name}])`（`@deepseek-ai/dsh-attachment`），
  得到 `ImageAttachmentRef` 后以 `{ type: 'image', attachment: ref }` 放进 `followup` 内容；需要给包加
  peerDependency，且 store 不可用时回退 v1。

### 4.3 截断与生命周期（对应「截断和 new」）

| 场景 | 机制 |
|---|---|
| 入站超长文本 | ≤4,000 字直接注入；>4,000 字存 `$DSH_HOME/weixin/inbox/<id>.txt`，注入「全文见附件路径 + 前 2,000 字」 |
| 出站超长 | 按 2,000 字切分（段落→换行→空格）；>8 段改为「前 2 段 + 全文 .md 文件」 |
| 上下文快满 | 交给 dsh compaction；同时在回合结束检查占用，≥80% 时在回复尾部提示「发送 /new 开新会话」 |
| 自动新会话 | 满足任一即换新：空闲 > `autoNewIdleDays`（默认 7 天）、会话轮次 > `autoNewTurns`（默认 200）、同一会话连续 3 次模型上下文溢出。换新时在微信发一行「已开新会话（旧会话 ID …）」 |
| 手动新会话 | `/new`；旧 session 保留可查，不做删除 |

## 5. 流式回复

- 订阅 `agent/assistant-stream`：`start` 只记时间；`chunk` 累积；`end` 收尾。
- 发送节流（默认，可配）：
  - 首响：收到消息 4s 内无字 → 发占位「⏳ 思考中…」（可关）。
  - 增量：按句末标点（。！？；\n）或累计 ≥200 字或距上次 ≥2.5s 触发一次发送；单条 ≤2,000 字。
  - 限流：全账号 5 条/60s（可配）；超限进发送队列，最小间隔 12s。
  - 单回合最多 4 条流式分段，其余合并进最后一条（防止刷屏/触发限流）。
- **工具进度气泡**：模型调用工具时发 type 11/12 进度项（见 002 §4.1），每回合最多 3 个，之后合并为「仍在执行…」；与流式正文分开发送，共用限流。
- 失败：单条发送失败重试 2 次（指数退避，`-14` 不重试而是标记需重扫）；仍失败则写 `$DSH_HOME/weixin/logs/undelivered.jsonl`，并在设置页诊断区显示。
- **必须实测**：流式多消息是否触发服务端限流/合并/顺序错乱；实测结论回写到 `docs/002-ilink-protocol.md` 的「实测」表。

### 5.1 事件契约（已在 0.2.3-alpha.3 源码核实）

```js
// 正文流式：按 agent 过滤；chunk 里只取 text-delta
ctx.on('agent/assistant-stream', ({ agent, frame }) => {
  if (agent !== ourAgent) return
  if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') buffer(frame.chunk.text)
  if (frame.type === 'end') flush()          // outcome.kind === 'committed' | 'abandoned'
})

// 工具进度：会话事件流（hook 到 session/event，按 sessionId 过滤）
ctx.on('session/event', (ev) => {
  if (ev.type === 'tool/call') onToolStart(ev.data)     // 可发 type 11 气泡
  if (ev.type === 'tool/result') onToolEnd(ev.data)     // 可发 type 12 气泡
})
```

- `frame` 结构：`{type:'start', turn, step}` / `{type:'chunk', index, chunk}` / `{type:'end', outcome}`；
  `chunk` 为 `StreamChunk`：`text-delta`（正文）、`reasoning-delta`（思考，**不要发**）、`tool-call-delta`（工具参数增量）。
- 同一回合可能有多条 assistant 流（工具调用之间）；以 `turn` 归并，`end(committed)` 后等 `whenIdle()` 收尾。

## 6. 斜杠命令（owner-only；未知命令不转给模型）

| 命令 | 行为 |
|---|---|
| `/new` | 结束当前会话映射，下一条消息新建（旧 session 保留） |
| `/stop` | `agent.cancel({kind:'user'})`，回「已停止」 |
| `/status` | 账号状态、当前 sessionId、preset/model、本回合耗时、上下文占用、窗口剩余时间 |
| `/model <id>` | 切换当前会话模型（写入下一回合） |
| `/preset` | 查看本会话/本 peer 覆盖/全局默认与可选预设名册 |
| `/preset <id>` | 只改**本 peer** 的人格/工具组合（下一次新建会话生效；当前会话提示 /new），不动全局默认 |
| `/preset reset` | 清除本 peer 覆盖，回到全局默认 `defaultPreset`（同样下一次新建生效） |
| `/notify on\|off` | 本 peer 的回合结束通知开关 |
| `/approve <code>` / `/deny <code>` | 审批应答（见 003） |
| `/help` | 命令清单（≤1,500 字） |

命令解析规则：整条消息 trim 后以 `/` 开头：首个 token 在表内才算命令；不在表内回 `/help` 文本，不转发给模型（issue #73 口径）。非 owner 发送命令 → 忽略并记录审计（不回显帮助，避免探测）。

## 7. 通知与主动推送

三种来源，**共用 OutboundSender 与窗口检查**：

1. **agent 主动**：`wechat_send_text` / `wechat_send_media` 工具（任何会话可用，但 recipient 必须是已知 chat，默认 owner）。
2. **定时任务**：用 dsh 自带 schedule（`target` 只有 `this_session`/`new_once`/`new`，**不能**指定任意微信会话）。
   正确用法：定时任务在自己的会话里跑，到点由 agent 调 `wechat_send_text` / `wechat_send_media` 推送；
   插件只负责窗口检查与失败入队，不实现 cron。
3. **事件推送**（默认关）：`notifyOnTurnEnd`（回合完成摘要）、`notifyOnError`（回合失败）由插件订阅 agent 事件后主动发。

**24h 窗口**：iLink 允许在用户最后发言后一定时间内主动发（社区口径 24h，需实测）。发送前检查 `lastInboundAt`：
- 在窗口内 → 直接发。
- 超窗 → 不重试，写 `undelivered.jsonl`（`reason: window-expired`，与 #71 同一份队列），设置页「待送达」列表可见；
  用户下次发言时补发一条汇总（默认开，`notify.summaryOnNextInbound` 可关；汇总成功后从队列移除，避免重复补发）。
- **禁止**保活脚本/伪造消息绕过窗口（条款禁止）。

**媒体出站**：图片（jpg/png）、文件（≤25MB，实测上限）、视频——必须；语音出站需要 silk 编码，v1 标为实验：先实测 wav→silk 是否可被接受，不行就降级为文本+文件。

## 8. 工具面（原生工具，不做 MCP）

| 工具 | 参数 | 说明 |
|---|---|---|
| `wechat_send_text` | `text`, `to?`(默认 owner), `account?` | 只允许发给已知 chat；返回 messageId |
| `wechat_send_media` | `path`\|`url`, `kind?`(image/file/video/voice), `to?`, `account?` | 本地路径须在允许目录内（workspace / DSH_HOME），大小上限可配 |
| `wechat_list_chats` | — | 最近 20 个 chat（脱敏 id 前缀 + 最后活跃时间） |
| `wechat_status` | — | 账号、连接状态、窗口剩余、发送队列长度 |

工具在**所有** dsh 会话可见（不只微信会话），因此设置页有总开关与「仅 owner 会话可用」限制。

## 9. 设置页（Client 插件）

Settings 新增 section `weixin`，六个分组：

1. **连接**：账号卡片（名称/状态/最后活跃）、刷新二维码（后端生成 QR → 展示 + 60s 倒计时 + 自动轮询状态）、解绑（清 token/游标，保留历史会话）。
2. **行为**：默认 preset、模型覆盖、流式开关与节流参数、占位文案、自动新会话策略（天/轮次/占用阈值）。
3. **安全**：owner（绑定者，只读）、白名单列表、审批超时（默认 60s）、每日入站/出站上限、允许的工具前缀黑名单、媒体大小上限。
4. **通知**：回合结束/错误/定时任务开关、静默时段、超窗处理（记录/下次补发）。
5. **诊断**：最近 50 条脱敏事件、发送队列、待送达、导出日志。
6. **关于**：版本、协议版本、文档链接。

**限制（已核实）**：第三方插件不能新增 Remote 命名空间（`dsh-api-remotes/client` 的贡献是固定列表，由 Typert 代码生成）。
所以设置页**只做配置**（走既有 `settings` 命名空间）；**连接与二维码走 Plugins 页的 connector account**（`ctx.cliAccounts.register` + 包内 `bin/weixin-cli`），
与会话内兜底工具 `wechat_login`。详见 [008-connection-ux.md](008-connection-ux.md)。

## 10. 失败与恢复

| 场景 | 行为 |
|---|---|
| 网络断 | 长轮询指数退避（2s→60s），状态「重连中」 |
| `-14` token 失效 | 暂停该账号轮询，状态「需重新扫码」，设置页 + 微信（若仍可发）提示 |
| 游标丢失/损坏 | 从空游标重开（可能重放少量消息），日志告警 |
| 发送失败 | 重试 2 次；仍失败队列持久化，进程重启后续发 |
| agent 创建失败 | 回微信「会话初始化失败：<原因>」，本轮消息保留在 inbox 文件 |
| 插件卸载/关闭 | 停轮询、dispose agent、flush 状态；token 保留（下次免扫码） |
| 多账号 | 每账号独立 token/游标/限流；peer key 含 accountId |

## 12. 配置项（Host Config schema，供 #68/#75 共用）

用 Cordis 配置 schema（与其它插件一致：`export const Config = z.object({...})`）声明；**账号与 token 不进 Config**（在 `$DSH_HOME/weixin/accounts.json`，设置页通过 Host Remote 投影为脱敏视图）。

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | bool | true | 总开关（关=停轮询、工具仍注册但发送直接拒绝） |
| `workspace` | string | `$DSH_HOME/weixin/workspace` | 微信会话 cwd（决定 fs 与记忆桶） |
| `defaultPreset` | string | `weixin` | 新建会话的 preset（默认走微信专用 preset，见 §12.1）；不覆盖已记录值 |
| `provider` | string? | 空=跟随 `agentDefaultModel` | 新建会话的 provider 路由覆盖（如 `openrouter` 走免费模型） |
| `model` | string? | 空=跟随 preset/默认 | 新建会话的模型覆盖 |
| `streaming.enabled` | bool | true | 流式回复 |
| `streaming.minIntervalMs` | int | 2500 | 两段之间最小间隔 |
| `streaming.maxChunksPerTurn` | int | 4 | 每回合最多几段 |
| `streaming.placeholderAfterMs` | int | 4000 | 多久没字发占位（0=关） |
| `flow.autoNewIdleDays` | int | 7 | 空闲超过即自动新会话 |
| `flow.autoNewTurns` | int | 200 | 会话轮次上限 |
| `flow.idleDisposeMinutes` | int | 30 | 空闲多久释放 agent（session 保留） |
| `security.allowlist` | string[] | `[]` | 额外允许的 peer id（owner 始终允许） |
| `security.approvalTimeoutMs` | int | 60000 | 审批等待 |
| `security.maxApprovalsPerTurn` | int | 3 | 每回合审批上限 |
| `security.dailyInbound` / `dailyOutbound` | int | 200 / 200 | 每日上限 |
| `security.mediaMaxBytes` | int | 26214400 | 出站媒体上限（25MiB） |
| `security.denyToolPrefixes` | string[] | `[]` | 工具黑名单前缀 |
| `notify.onTurnEnd` / `onError` | bool | false / false | 回合结束/失败推送（事件推送默认关；`/notify on\|off` 按 peer 覆盖 onTurnEnd） |
| `notify.summaryOnNextInbound` | bool | true | 超窗入队后，下次用户发言时补发一条汇总 |
| `notify.windowMs` | int | 86400000 | 主动推送窗口（社区口径 24h，实测后调整） |
| `notify.quietHours` | string? | 空 | `"23:00-07:00"` 静默；只静默事件推送，不丢工具/定时任务的显式发送 |
| `log.level` | string | `info` | 日志级别（始终脱敏） |

设置页只编辑这些字段；账号/二维码/解绑走 Remote 操作。

**Seam（#75 实测）**：dsh 的 `settings` 命名空间只投影 `Config` 中标记 `.volatile()` 的字段；未标记的字段不会出现在 `settings.describe`，设置页也无法写入。因此 #68 声明 `Config` 时，上表字段（含嵌套分组内的字段）必须逐个 `.volatile()`；不要把分组对象和它的子字段同时标记 volatile（Cordis 会以「volatile fields require a fixed object path」拒绝启动）。

### 12.1 微信专用 preset（`weixin`，#92）

随插件在 `cordis.patch.yml` 里以 `@deepseek-ai/dsh-agent-preset` 行声明：

| 项 | 值 |
|---|---|
| id / name | `weixin` / 微信通道 |
| order | 5（名册里排在自带 preset 之后） |
| 人格前缀 | 短句、纯文本；禁 Markdown 表格/多级标题/大代码块；澄清只发**一条纯文本**；危险操作走 `/approve` 审批流；长内容写文件后用 `wechat_send_media` 发 |
| 不含 | `tool-ask-user`（提问卡片）、`plan-mode`（计划模式）——手机上不可见，见 004 的 #94 |
| 保留 | bash/pwsh、fs、fs-search、jobs、schedule、skills、goal、todo、compaction、delegation（subagent/workflow）、web（search+fetch）、cordis、present、document、plugin-manager |

设计取舍：微信是「一问一答、纯文本」的窄通道，需要**澄清时只能提问**，因此不挂提问卡片工具，改为在提示词里要求用一条纯文本提问；
同理不挂计划模式（移动端无法批准计划），需要批准的危险操作统一走审批流 `/approve <code>`。
preset 只声明能力面，peer 用哪个 preset 由 `defaultPreset` + `/preset` 决定（§4.2）。

## 11. 与发布/安装的关系

- 包：单包 `packages/dsh-weixin`（npm `@kuaizhongqiang/dsh-weixin`，host + client 双入口），`engines.dsh` 对齐当前 0.2.x。
- 协议层：`packages/dsh-weixin/src/protocol/`（vendored 腾讯 MIT 协议层改写，保留 LICENSE/NOTICE 与来源说明）。
- 运行时统纯 ESM `.mjs`，无构建步骤（与 `dsh-plugins/plugins/stock|github` 一致）。
- 安装：**bundle 形态**（profile `dependencies` + `dsh.profile.bundles` + `pnpm install` + 重启），见 [007-packaging.md](007-packaging.md)；
  带设置页的插件不能只放 `plugins/` 目录（host-only）。安装脚本幂等、改 profile 前备份；`dsh-launcher/ecosystem.json` 增条目；技能 `install-weixin`。
- 发布随伞仓 tag，遵守 `docs/RELEASING.md`。
