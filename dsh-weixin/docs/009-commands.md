# 009 斜杠命令与自动换新契约（issue 07 / #73）

> 设计口径以 [001-design.md](001-design.md) §4.3（自动新会话）与 §6（命令）为准；
> 本文只补「命令层 ⇄ outbound ⇄ bridge」这一层的模块边界与返回值形状，不改变 001 的语义。
> 实现：`packages/dsh-weixin/src/commands.mjs`、`src/autonew.mjs`，纯 Node ESM、无网络单测。

## 1. 模块边界（issue #73 明确约定）

```
InboundRouter ──► CommandRouter.handle() ──► { kind:'reply' | 'action' | 'message' | 'dropped' }
                                                    │
                       插件 index 执行：sender.sendText(peer, text) / bridge.rotate() / bridge.setModel() ...
```

- **命令层不发送微信消息**，也不直接 import outbound；回复文本以 `{ kind:'reply', text }` 返回，
  由插件 index 通过注入的 `sender.sendText(peer, text)`（#71 接口）发出。
- **命令层不直接驱动 bridge**：会改变状态的动作以 `{ kind:'action', ... }` 返回，由 index 调
  bridge / approval / notify。`/status` 只读 `sessions.state(peer)` 与可选的 `status(peer, state)`。
- 自动换新由 `AutoNewManager` 调 `sessions.rotate(peer, { reason })` 改映射，并通过注入的
  `sender.sendText` 发一行提示；**任何一层都不 inline dispose agent**，旧 agent 交给 bridge 的空闲回收。

## 2. 解析与 owner

```js
parseCommand(' /model deepseek-chat ') // { kind:'command', name:'model', args:'deepseek-chat', argv:['deepseek-chat'] }
parseCommand('你好 /help')              // { kind:'message' }
parseCommand('/wat')                    // { kind:'unknown', name:'wat' }
```

- 整条消息 trim 后以 `/` 开头且首个 token 在表内才算命令；命令名大小写不敏感。
- **未知 `/x` 不转发模型，回 `/help` 文本**（issue #73 目标 + 负责人 2026-12-01 边界约定）；
  001 §6 的解析规则已同步为这一口径。
- 命令仅 owner 可用。owner 判定由插件 index 注入 `isOwner(peer, fromUserId)`；owner 为扫码绑定的
  `ilink_user_id`（003 §2），allowlist 只用于普通消息放行，不能授权命令。
- 非 owner 发命令：返回 `{ kind:'dropped', reason:'not-owner' }`，只写审计
  （`{ type:'command-dropped', peer, fromUserId, command }`，不含正文），不回显帮助。
- 非 owner 的普通消息仍返回 `{ kind:'message' }`：是否放行由账号层 allowlist 决定（003 §2）。

## 3. 命令结果与 index 的动作

| 命令 | `handle()` 结果 | 插件 index 执行 |
|---|---|---|
| `/help` | `{ kind:'reply', text }` | `sender.sendText(peer, text)` |
| `/status` | `{ kind:'reply', text }` | 同上（text 由 `formatStatus(facts)` 生成） |
| `/new` | `{ kind:'action', action:'session/new' }` | `bridge.rotate(peer, { reason:'manual' })`，再发 `formatNewSessionNotice(result)` |
| `/stop` | `{ kind:'action', action:'session/stop' }` | `bridge.stop(peer)`，再发 `formatStopReply(stopped)` |
| `/model <id>` | `{ action:'session/model', model }` | `bridge.setModel(peer, model)`，回 `formatModelReply(model)` |
| `/preset` | `{ action:'session/preset', mode:'info' }` | 用 `ctx.agentPresets.list()` + `bridge.state(peer)` 组 facts，回 `formatPresetInfo(facts)` |
| `/preset <id>` | `{ action:'session/preset', presetId }` | `bridge.setPreset(peer, presetId)`，回 `formatPresetReply(presetId)` |
| `/preset reset` | `{ action:'session/preset', mode:'reset' }` | `bridge.setPreset(peer, '')` 清除 peer 覆盖，回 `formatPresetResetReply(defaultPreset)` |
| `/notify on\|off` | `{ action:'notify/set', enabled }` | notify 服务持久化（#77），回 `formatNotifyReply(enabled)` |
| `/approve <code>` | `{ action:'approval/answer', decision:'approve', code }` | approval answerer（#76）应答，fail closed |
| `/deny <code>` | `{ action:'approval/answer', decision:'deny', code }` | 同上 |

- 参数缺失/非法时直接返回 `{ kind:'reply', text:'用法：…' }`，不产生 action。
- `/status` 的 facts 字段：`peer/sessionId/generation/turns/presetId/model/accountStatus/contextUsage/
  turnElapsedMs/windowRemainingMs`；缺失的显示「未知」。`contextUsage` 接受 0–1 比例或百分数。
- 文案 helper 统一放在 `commands.mjs`，避免 index 与测试各写一套：`formatNewSessionNotice`、
  `formatStopReply`、`formatModelReply`、`formatPresetReply`、`formatPresetInfo`、`formatPresetResetReply`、
  `formatNotifyReply`、`formatStatus`、`helpText`、`unknownCommandText`。
- `/preset` 三种用法的语义（#93）：**peer 级覆盖**，只写该 peer 的 `state.presetId`，不改全局 `defaultPreset`；
  `reset` 删除 `presetId` 后下一次新建会话回落到全局默认。三种用法都只影响**下一次新建**，
  当前会话继续用自己在 session log 里记录的 preset（映射里的 `sessionPreset`，`/new` 才切换）。
- `presetId`（peer 选择）与 `sessionPreset`（当前会话记录值）分开落盘：恢复/重用会话时 `presetId`
  **不会被会话记录值回写**，所以「设了 peer preset、还没 `/new` 就重启（或空闲回收后再来消息）」
  选择仍然保留；`/status` 的「预设」显示会话实际运行的 `sessionPreset`。
- `/help` 静态文案 ≤1,500 字（单测断言）。

## 4. 自动换新（001 §4.3）

三种触发，按序判定：

| 触发 | 条件 | 检查时机 |
|---|---|---|
| 空闲 | `now - lastActiveAt > autoNewIdleDays`（默认 7 天） | 下一条入站投递前 `checkBeforeDeliver` |
| 轮次 | `turns > autoNewTurns`（默认 200） | 回合结束 `afterTurn` |
| 上下文 | 同一 session 连续 `3` 次模型上下文溢出 | 回合结束 `afterTurn({ contextOverflows:true })` |

- **80% 上下文占用不是换新触发**：按 001 §4.3 只回一条「可发送 /new」的提示
  （`NEW_SESSION_SUGGESTION`），不 rotate。这是 issue #73 目标文字与 001 的差异，按 001 执行。
- 连续溢出计数按 `sessionId` 隔离：换新或 bridge 自动重建会话后从 0 开始；一次正常回合清零。
  宿主可用 `isContextOverflowError(error)` 归类模型错误。
- 触发后 `AutoNewManager` 调 `sessions.rotate(peer,{reason})`，再发一行
  `已开新会话（旧会话 ID …）`；审计 `{ type:'auto-new', peer, reason, oldSessionId, newSessionId }`。
- `sessions` 契约：`state(peer)` 读映射、`rotate(peer,{reason})` 改映射；`sender.sendText(peer,text)`
  发提示。两者都由 index 注入，测试用 fake。
- **不 dispose**：rotate 只把映射置 `pending` 并把旧 agent 移入 bridge 的 retired 集；bridge 的
  空闲 sweep（默认 30 分钟）在旧 agent idle 后 dispose。旧 session 日志始终保留。

## 5. 测试

```bash
node --test dsh-weixin/packages/dsh-weixin/test/commands.test.mjs \
  dsh-weixin/packages/dsh-weixin/test/autonew.test.mjs \
  dsh-weixin/packages/dsh-weixin/test/bridge-rotation.test.mjs
```

覆盖：命令表逐项、大小写/未知/纯文本、非 owner 丢弃与审计、help 长度、参数校验、status 文案、
三种换新触发与计数重置、80% 只提示、`/new` 后旧 session 保留且不 inline dispose、retired 空闲回收、
`/preset` 只影响下一次新建、`/model` 写入下一回合。
