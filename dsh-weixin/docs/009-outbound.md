# 009 出站发送器契约（issue 05 / #71）

> 本文是实现契约，不是设计文档：设计口径以 [001-design.md](001-design.md) §5 §7 §10 为准，
> 协议字段以 [002-ilink-protocol.md](002-ilink-protocol.md) §3 §4.1 §5 §6 为准，安全以
> [003-security.md](003-security.md) 为准。实现位于 `packages/dsh-weixin/src/outbound/`
> （纯 Node ESM、无构建、单测不联网）。
>
> 边界（2026-12-01 负责人定）：**#71 是出站发送的唯一实现**。命令层 #73、媒体 #72、通知 #77、
> 工具 #74 只能调用本文的 `sendText` / `sendMedia` / `flush` / `pending`，不得自己发 `sendmessage`。
> 媒体 #72 负责加密上传，`sendMedia` 只接收已上传好的 item，负责组包、限流、重试、待送达。

## 1. 对外接口

```js
import { createOutboundSender } from './src/outbound/index.mjs'

const sender = createOutboundSender({ account, api, logger, limits, clock })
sender.on('send-failed', handler) // 可选；见 §5

await sender.sendText(peer, 'hello')            // 自动 2000 字切分
await sender.sendMedia(peer, item)              // item 由 #72 上传完成后给出
await sender.flush()                            // 等待当前队列（含重启续发）排空
sender.pending()                                // 尚未发出的条数
```

返回值（`sendText` / `sendMedia` 一致）：

```js
{
  ok: true,                 // 全部送达
  segments: 1,              // 实际尝试的条数（切分后）
  delivered: 1,
  queued: 0,                // 进入 undelivered 的条数
  messageIds: ['...'],
  errors: [{ code, message, reason }], // 失败/入队的错误（已脱敏）
}
```

补充方法（仍属于同一 sender，不绕过发送边界）：`on('send-failed'|'stale-token')`、
`undelivered()` / `undeliveredCount()`、`clearStaleToken()`、`startTyping(peer)` /
`stopTyping(peer)`、`handleEvent(name, payload)` / `attachBridge(bridge)`（流式/进度，见 §6）、
`close()`。`close()` 只清 typing/流式定时器，不强制发送；卸载前先 `await flush()`。

- 工厂只做同步初始化；读取 `undelivered.jsonl` 在后台开始，`flush()` 会先等它完成。
- 一个 `account` 一个 sender（限流、`-14` 状态、undelivered 续发都按账号）。
- `peer` 推荐用会话桥的 peer key `${accountId}:${peerUserId}`；也接受裸 `peerUserId`（自动补账号前缀），
  或 `{ accountId, peerUserId }`。缺省时回落到 `account.owner`。

### 1.1 `account`

```js
{
  id: 'acct-1',                    // 也接受 accountId / botId
  owner: 'o9cq...@im.wechat',      // 兜底收件人；可选
  channelVersion: '2.4.10',        // base_info.channel_version；可选
  botAgent: 'dsh-weixin/0.1.0',    // base_info.bot_agent；可选（≤256B）
  getContextToken(peer) {},        // 可选：读最新 context_token（#68 账号服务）
  setContextToken(peer, token) {}, // 可选：响应回写 context_token
  contextTokens: new Map(),        // 或 Map / 普通对象；与上面两法二选一即可
}
```

`context_token` 是消息级的（002 §3/§8.1）：发送时必须原样回带，响应返回新值时覆盖保存。
sender 自己也会在内存里记住最新值；有 `setContextToken` 时同步给账号服务落盘。

### 1.2 `api`（协议层 seam，由 #67 提供）

#67 已实现 `createIlinkApi`（`src/protocol/api.mjs`），seam 与本节一致：

```js
api = {
  // 发一条 sendmessage；body 就是 002 §3 的请求体（含 msg + base_info）
  async sendMessage({ account, body }) {
    // → { ret, errcode, errmsg, message_id, context_token }
  },
  // 可选：typing。ticket/getconfig 由协议层处理；必须自带 ≤3s 超时，
  // 不能拖慢正文发送。没有这个函数时 sender 静默跳过 typing。
  async sendTyping({ account, toUserId, status }) {}, // status: 1 开始 / 2 取消
}
```

sender 负责组 `msg`：

```js
{
  from_user_id: '',
  to_user_id: <peerUserId>,
  client_id: <入队生成的 UUID；同一条重试复用>,
  message_type: 2,
  message_state: 2,
  context_token: <peer 最新值>,
  run_id: <有回合时带>,
  item_list: [...],
}
```

`ret`/`errcode` 非 0 视为失败（协议层若选择抛错，错误对象带 `ret`/`errcode`/`code` 亦可）。
`client_id` 在入队时生成一次，同一消息的重试复用同一个值（幂等）；不同消息不同。

### 1.3 `logger`

接受 `(level, message, meta?)` 函数，或 `{ log, info, warn, error }` 对象。sender 只记
事件名/条数/脱敏后的 peer，不记正文、不记 token；错误消息先过 redactor。

### 1.4 `limits`

```js
limits = {
  rate:       { count: 5, windowMs: 60000, minIntervalMs: 12000 },
  retry:      { retries: 2, baseDelayMs: 1000, maxDelayMs: 8000 },
  text:       { maxChars: 2000 },
  streaming:  {
    enabled: true,
    minIntervalMs: 2500,          // 距上次发送的最短节流间隔
    triggerChars: 200,            // 累计多少字触发一段
    maxChunksPerTurn: 4,          // 每回合最多几段（末段保留给合并）
    placeholderAfterMs: 4000,     // 0=关
    placeholderText: '⏳ 思考中…',
  },
  typing:     { enabled: true, keepaliveMs: 10000 },
  undeliveredFile: '<$DSH_HOME/weixin/logs/undelivered.jsonl>',
  maxUndelivered: 1000,           // 读取时上限，超出保留最新
}
```

`clock` 是可选依赖（`{ now, setTimeout, clearTimeout, sleep }`），仅测试注入虚拟时钟；
生产使用系统时钟。

## 2. 文本切分（`split.mjs`）

- 单条上限 **2,000 字符**（可配），按 **段落 `\n\n` → 换行 `\n` → 空格** 的优先级找最后切点；
  找不到再按字符硬切。
- 按 **Unicode 码点**切，不按 UTF-16 code unit 或字节切；硬切不落在组合符/ZWJ/变体选择符/
  肤色修饰符/成对 regional indicator 中间，emoji 不会被拆成半个。
- 不变量：`splitText(text).join('') === text`；每段 ≤ `maxChars`（除非单个不可分字素本身超限）。
- 空串返回 `[]`；纯空白不发送。
- 001 §4.3 的「>8 段 → 前 2 段 + 全文 .md 文件」需要媒体出站（#72）提供「本地文件 → item」，
  不在本 issue 实现；`sendText` 会发完全部 ≤2000 字段。遗留项在 issue #71 记录。

## 3. 限流（`rate-limit.mjs`）

- 每个 sender（=每个账号）一个 **滑动窗口**：默认任意 60s 内最多 5 条。
- 达到上限后排队等待窗口释放；**进入过限流状态后**，后续消息至少间隔 `minIntervalMs`
  （默认 12s）；队列全部排空后解除该间隔限制，下一次独立发言可立即发。
- 所有发送（正文分段、占位、工具进度、媒体）共用同一个限流器；typing 不占额度。
- 同一 peer 串行（FIFO），不同 peer 可并行，但共用限流器。

## 4. 重试与 `-14`

- 每条消息失败后最多重试 **2 次**（共 3 次尝试），指数退避 `baseDelayMs * 2^(n-1)`
  （默认 1s、2s），受 `maxDelayMs` 封顶。
- `ret/errcode/code = -14`：**不重试**，标记该账号 `stale-token`；本条与之后的消息直接进入
  undelivered（不再打服务端），并 emit 一次 `stale-token` 事件。重扫后宿主调用
  `sender.clearStaleToken()`（或重建 sender）恢复。
- HTTP/网络/`ret != 0` 走重试；重试仍失败 → undelivered。
- 重试的每次实际请求都重新占限流额度。

## 5. 失败与 `undelivered` 队列（`undelivered.mjs`）

- 路径：`$DSH_HOME/weixin/logs/undelivered.jsonl`（目录 0700、文件 0600，追加写）。
- 每行一条 JSON：

  ```json
  {
    "id": "<uuid>", "accountId": "acct-1", "peer": "acct-1:o9cq...@im.wechat",
    "toUserId": "o9cq...@im.wechat", "items": [{ "type": 1, "text_item": { "text": "..." } }],
    "contextToken": "...", "clientId": "...", "runId": "...",
    "reason": "send-failed|stale-token|window-expired",
    "attempts": 3, "createdAt": 1796000000000, "lastError": { "code": "-2", "message": "..." }
  }
  ```

- 重启后 `createOutboundSender` 自动读取本账号记录并重新入队；成功一条删一条；再次失败保留原记录，
  不重复追加。读取时坏行跳过并告警。恢复时复用记录里的 `clientId`/`contextToken`。
  **`reason: 'window-expired'` 的记录不自动续发**：它们由 #77 的 `NotifyService` 在用户下次发言后
  汇总补发并删除（001 §7）；若自动续发会绕过 24h 窗口判定。
- 多账号默认共用一个文件；每条记录带 `accountId`，各 sender 只恢复自己的记录。删除记录是原子重写，
  因此约定「同一进程同一文件只有一个写者」；如要完全隔离可给每个账号配 `limits.undeliveredFile`。
  `sender.undeliveredStore` 暴露同一个 `UndeliveredStore` 实例，`NotifyService` 必须复用它而不是另开一个。
- `sender.on('send-failed', handler)` 载荷：

  ```js
  {
    accountId, peer,
    kind: 'text'|'media'|'stream'|'placeholder'|'tool-progress'|'tool-overflow',
    itemType, text?, attempts, at, queued: true,
    reason: 'send-failed'|'stale-token',
    error: { code, message },      // 已脱敏
  }
  ```

  #77 用它做「待送达」展示/通知；设置页也可调用 `sender.undelivered()` 取全量记录、
  `sender.undeliveredCount()` 取条数。
- `flush()` 等待 `undelivered` 续发与当前队列都排空；`pending()` 返回尚未结算的发送条数
  （不含正在积累的流式 buffer）。

## 6. 流式、占位与 typing

订阅会话桥（006 §4）事件：`turn-start` / `assistant-delta` / `tool-progress` /
`tool-overflow` / `turn-end` / `turn-idle`。可直接 `sender.attachBridge(bridge)`（返回解绑函数），
也可逐个调 `sender.handleEvent(name, payload)`。

- **typing**：`turn-start` 发 status=1，之后每 `typing.keepaliveMs` 重发；`turn-idle`/取消发 status=2。
  失败只记日志，绝不影响正文。
- **占位**：`turn-start` 起 `placeholderAfterMs` 内没有任何 `text-delta` → 发
  `placeholderText`（默认「⏳ 思考中…」）；首个 delta 到达即取消。占位不占流式段数。
- **流式分段**：delta 累积，满足任一即发一段：
  1. 出现句末标点 `。！？；\n`；
  2. 累计 ≥ `triggerChars`（200）；
  3. 距上次发送 ≥ `minIntervalMs`（2500ms）。
  每段仍走 2000 字切分；`maxChunksPerTurn=4` 时前 3 段实时发，剩余在 `turn-idle` 合并为第 4 段
  （若合并后仍 >2000 字，则按 §2 再切，实际条数可能超过 4——2000 字硬上限优先）。
- `streaming.enabled=false`：不实时发、不发占位，`turn-idle` 一次性发完整回复。
- `turn-end` 只表示不会再有正文帧；`turn-idle` 才收尾（flush、停 typing）。

## 7. 工具进度（type 11/12）

- `tool-progress`：`phase=start` 发 type 11，`phase=end` 发 type 12；字段按 002 §4.1：

  ```js
  { type: 11, create_time_ms, is_completed: false,
    tool_call_start_item: { tool_name, tool_call_id } }
  { type: 12, create_time_ms, is_completed: true,
    tool_call_result_item: { tool_name, tool_call_id, status } }
  ```

- 与正文共用 `context_token`、`run_id` 和限流；走同一 peer FIFO，顺序不乱。
- 「每回合最多 3 个、第 4 个起合并为一条『仍在执行…』」由会话桥（006 §4.1）判定并发
  `tool-overflow`；sender 只负责把该事件作为一条文本发出去，不重复计数。

## 8. 模块与测试

```
packages/dsh-weixin/src/outbound/
├── split.mjs        # 2000 字切分（段落→换行→空格→码点）
├── rate-limit.mjs   # 滑动窗口 + 过限流后的最小间隔
├── undelivered.mjs  # JSONL 追加/读取/原子删除、0600
├── typing.mjs       # typing 开始/keepalive/取消
├── sender.mjs       # 组包、队列、重试、-14、流式、占位、进度
├── media.mjs        # #72 图片/视频/文件加密上传 → 可直接交给 sendMedia 的 item
└── index.mjs        # 导出
```

测试不联网、不依赖 harness：

```bash
node --test dsh-weixin/packages/dsh-weixin/test/outbound-*.test.mjs
```

## 9. 遗留 / 上游依赖

1. `api.sendMessage` / `api.sendTyping` 由 #67 协议层 `createIlinkApi` 提供；本 issue 只按 §1.2 的 seam 注入。
2. `sendMedia` 的加密上传由 #72 的 `src/outbound/media.mjs` 提供（`uploadImage` / `uploadVideo` /
   `uploadFile` 返回可直接交给 `sendMedia` 的 item）；本 issue 只验证「已上传 item → 组包发送」。
3. 001 §4.3 的 >8 段转 `.md` 文件依赖 #72；未在本 issue 实现。
4. 002 §7 的 T3（流式多消息）/T4（限流阈值）/T12（重启恢复）需真机扫码后回写结论。
