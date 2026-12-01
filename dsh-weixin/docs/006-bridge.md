# 006 会话桥契约（issue 04 / #70）

> 本文是实现契约，不是设计文档：设计口径以 [001-design.md](001-design.md) §4–§5 为准，
> 协议字段以 [002-ilink-protocol.md](002-ilink-protocol.md) §4.1 为准。实现位于
> `packages/dsh-weixin/src/bridge/`（纯 Node ESM，无网络单测）与 `src/preset.mjs`。
> 本文只补「桥 ⇄ outbound」这一层的事件形状与生命周期，不改变 001 的会话模型。

## 1. 模块边界

```
InboundParser ──► ConversationRouter ──► SessionBridge ──► events ──► OutboundSender
                                              │
                                              ├─ ctx.agents.create/resume（preset 挂载）
                                              ├─ handle.agent.followup / cancel
                                              ├─ agent/assistant-stream（正文）
                                              └─ session/event 的 turn/tool 事件（进度）
```

- 桥**不发送**微信消息、不做切分/限流；它只把 agent 侧的事实转成事件，由 issue 05 的
  `OutboundSender` 决定如何发。
- 桥**不解析**斜杠命令；`/stop` 等由 issue 07 的命令层调用桥的 `stop(peer)`。
- 桥只持久化身份映射；消息正文/上下文在 dsh session event log 里，游标由账号层维护。

## 2. 身份映射与状态

```
peer  key = `${accountId}:${peerUserId}`
state     = { sessionId, generation, presetId, cwd, model?, createdAt, lastActiveAt, turns, title, pending? }
file      = `$DSH_HOME/weixin/state.json`（0600；目录 0700；原子写 tmp+rename）
```

- 默认 `cwd = $DSH_HOME/weixin/workspace`（插件负责创建；设置页可改）。它决定 fs 工具相对路径与
  agent-memory 的 cwd 派生桶。`create` 的 `meta.cwd` 与映射里记录的是同一个值；`resume` 的 cwd 以
  session header 为准（配置变更只影响新建会话），桥在打开后把 header 的 cwd 回写映射。

- `sessionId` 由桥生成：`wx-${sha256(`${key}#${generation}`).hex.slice(0, 32)}`；
  `generation` 从 0 开始，恢复失败重建、`/new` 或自动换新时 +1（旧 session 保留）。换新只把映射置
  `pending:true`（sessionId 已预留、还没有 Agent），下一个 `deliver` 据此**新建**而不是 `resume`。
- 文件只允许上述映射字段；**不写消息正文、附件路径、token**。写入前按白名单裁剪。
- 文件损坏/不可读时告警并从空映射开始（宁可重建会话，不丢桥进程）。

## 3. 打开、恢复与回收

| 场景 | 行为 |
|---|---|
| 首次消息 | `ctx.agents.create({ sessionId, meta:{ cwd, agentPreset }, setup })`；`setup` 内 `ctx.agentPresets.mount(agentCtx, presetId)` |
| 插件重启后的消息 | 映射仍在：先 `ctx.agents.get(sessionId)`（别的客户端已打开则共享，不 dispose），否则 `ctx.agents.resume({ resumeSessionId, setup })` |
| 恢复失败 | 发 `session-recreated` 事件，`generation+1` 新建 session 并更新映射；旧 session 文件保留 |
| `/new` / 自动换新 | `rotate(peer,{reason})`：`generation+1`、`turns=0`、映射 `pending:true`；旧 session 日志保留，旧 live agent 移入 retired（**不** inline dispose），下一条消息新建 |
| `/model <id>` | `setModel(peer,id)`：写映射 `model`，live agent 用 `agent.model.select({provider,model})` 于下一步生效；恢复时在 `setup` 里补同一选择 |
| `/preset <id>` | `setPreset(peer,id)`：只写映射 `presetId`，下一次新建会话生效；当前会话保持自己记录的 preset |
| 空闲 30 分钟 | 仅当 `agent.status === 'idle'` 时 `handle.dispose()`（session 持久化保留），映射保留；下一条消息懒恢复 |
| 插件卸载 | 停监听/定时器，dispose 自己创建的 agent；共享来的 agent 不 dispose |

### 3.1 恢复时必须按记录重新挂载 preset（实测口径）

001 §4.2 已明确：恢复也必须传 `setup` 重新挂载 preset。实测（dsh `0.2.3-alpha.3`）：
`ctx.agents.resume` 没有 `setup` 时，`ctx.agentPresets.composedPreset(agent.ctx)` 为
`undefined`，agent 的工具集为空；上游 `packages/api/session-controller` 的 resume 也是用
`presetForSession(session)` 的记录值重新 `mount`。

因此桥的 `setup`（create 与 resume 共用）这样做：

```js
const recorded = ctx.agentPresets.presetForSession(agent.session) // create 时为 null
const presetId = recorded ?? configuredPreset                  // 只读，不把配置值写回已有会话
await ctx.agentPresets.mount(agentCtx, presetId)
```

- resume **不覆盖**会话已记录的 preset：配置默认值只用于新建。
- 记录值已从 roster 删除时 mount 失败，按「恢复失败」自动新建（用当前配置的 preset）。

## 4. 事件契约（`bridge.on(name, handler)`）

所有事件都带 `peer` 与 `sessionId`；同一回合的正文与工具进度带同一个 `runId`
（每回合由桥生成，`run-<uuid>`）。

| 事件 | 载荷 | 说明 |
|---|---|---|
| `session-opened` | `{ peer, sessionId, resumed, presetId }` | create/resume 完成 |
| `session-recreated` | `{ peer, oldSessionId, newSessionId, reason }` | 恢复失败已自动新建 |
| `message-delivered` | `{ peer, sessionId, messageId }` | 已 `followup` 入 inbox |
| `turn-start` | `{ peer, sessionId, runId, turn }` | 回合边界（session/event `turn/start`） |
| `assistant-start` | `{ peer, sessionId, runId, turn, step, attemptId }` | 对应 stream `start` |
| `assistant-delta` | `{ peer, sessionId, runId, turn, step, attemptId, text, fullText }` | 只取 `text-delta` |
| `assistant-end` | `{ peer, sessionId, runId, turn, step, attemptId, text, outcome }` | 对应 stream `end`；`outcome` 原样保留 |
| `tool-progress` | `{ peer, sessionId, runId, turn, step, phase, callId, toolName, status, sequence, displayed }` | `phase`=`start`/`end`；只对显示的工具有事件 |
| `tool-overflow` | `{ peer, sessionId, runId, turn, count, text }` | 第 4 个及以后工具合并成一条「仍在执行…」 |
| `turn-end` | `{ peer, sessionId, runId, turn, reason }` | session/event `turn/end`，该回合不再有正文帧 |
| `turn-idle` | `{ peer, sessionId, runId, turn }` | `turn-end` 后 `agent.whenIdle()` 完成；outbound 以此收尾 |
| `agent-status` | `{ peer, sessionId, status }` | `running` / `idle` |
| `agent-reaped` | `{ peer, sessionId }` | 空闲回收完成 |

### 4.1 工具进度（002 §4.1 的桥侧投影）

- 每回合**最多显示 3 个**不同 `callId`：前 3 个发 `tool-progress`（start/end）。
- 第 4 个及以后不再逐个显示；**只在该回合首次超出时**发一次 `tool-overflow`（
  文案 `仍在执行…`），outbound 用它代表整段进度，避免刷屏。
- `tool/result` 的 `status` 映射：无 `isError` → `completed`；错误码含
  `block`/`deny`/`reject` → `blocked`；其余 `isError` → `failed`；拿不到 → `unknown`。
- 工具名以 `tool/call` 的 `name` 为准；`tool/result` 只带 `toolCallId` 时按记录回填。
- `turn-end` 会清理该回合的进度状态；被 cancel 的回合没有 `tool/result` 也不阻塞。
- 只对桥跟踪的微信来源会话发进度事件；web/其他来源会话不经过桥。

### 4.2 流式正文

- 同一个回合可能被工具调用切成多条 assistant 流；它们共享同一 `runId`，正文按到达顺序累积。
- 只转发 `frame.chunk.type === 'text-delta'`；`reasoning-delta` 不进入微信回复；
  `tool-call-delta` 只用于提前记录工具名。
- `assistant-end` 是单条流结束（`outcome` 原样保留），**不是**回合结束；回合以 `turn-idle` 收尾。

### 4.3 入站媒体（v1）

- v1 不注入原生 image 附件：把已落盘的只读路径追加进模型正文，例如
  `[图片] 已保存：<path>`、`[文件] report.pdf 已保存：<path>`，让模型用 `describe_image`
  或自身视觉工具查看。媒体下载失败（只有 `error`、没有 `path`）时不追加路径，保留正文占位符。
- v1.1 再评估 `ctx.get('attachments')` + `admitEncodedImages()` 的原生附图路径；采用时需在包里
  声明 peerDependency 并单独说明。

## 5. 并发与生命周期

- 同一 `peer` 的 `deliver`/`stop`/回收串行（promise 链），不同 peer 并行。
- `stop(peer)`：`handle.agent.cancel({ kind: 'user' })`，等待 `whenIdle()`，返回是否确有 live agent。
- `rotate(peer,{reason})` 把旧 live agent 移入 retired 集；`sweepIdle()` 对 retired 与 live 用同一
  idle 阈值，仅在 agent idle 后 dispose（旧 session 日志不动）。`close()` 一并 dispose retired。
- `setModel` / `setPreset` / `rotate` 各发一个事件：`session-model-changed`
  `{peer, sessionId, model, applied}`、`session-preset-changed` `{peer, sessionId, presetId}`、
  `session-rotated` `{peer, oldSessionId, newSessionId, reason}`。
- `close({ disposeAgents = true })`：清监听与定时器，await 所有自有 handle 的 dispose；
  共享 agent 只解除跟踪。

## 6. 单测与 spike

单测不联网、不依赖 harness：

```bash
node --test dsh-weixin/packages/dsh-weixin/test/bridge.test.mjs \
  dsh-weixin/packages/dsh-weixin/test/bridge-state.test.mjs \
  dsh-weixin/packages/dsh-weixin/test/bridge-rotation.test.mjs
```

spike 在真实 harness 上跑「create → followup → stream → cancel → resume」：

```bash
DSH_HARNESS_ROOT=/path/to/deepseek-harness \
  node dsh-weixin/packages/dsh-weixin/spike/session-bridge.spike.mjs
```

spike 只用于开发回归，不被运行时导入；发布收口时 `files` 需排除 `spike/`。
