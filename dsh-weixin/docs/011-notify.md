# 011 通知服务契约（issue 11 / #77）

> 设计口径以 [001-design.md](001-design.md) §7 §10 §12 为准，出站契约见 [009-outbound.md](009-outbound.md)，
> 工具面见 [010-tools.md](010-tools.md)。实现：`packages/dsh-weixin/src/notify.mjs`，
> 纯 Node ESM、无构建、单测不联网。
>
> 本文只补「主动推送 ⇄ OutboundSender ⇄ dsh 事件/schedule」这一层的注入契约，不改变 001 的语义。

## 1. 模块边界

```
wechat_send_text/media ─┐
dsh schedule 任务 ──────┼─► NotifyService ─► 窗口判定 ─┬─ 窗内 ─► OutboundSender（#71）
agent turn/end·error ───┘                              └─ 超窗 ─► undelivered.jsonl（window-expired）
                                                                    └─ 下次发言 ─► 汇总补发
```

- **只做三件事**：① 发送前按 `lastInboundAt` 判定 24h 窗口；② 超窗写队列、下次发言补发汇总（可关）；
  ③ 可选订阅回合结束/错误事件做推送（默认关）。
- **不实现 cron**：定时任务用 dsh 自带 `schedule`，到点由任务自己会话里的 agent 调
  `wechat_send_text` / `wechat_send_media`；插件不感知 schedule 记录。
- **不直接发 iLink**：窗内一律走 #71 的 `OutboundSender.sendText` / `sendMedia`；本模块不组包、不重试、不加密。
- **不存消息正文**：`undelivered.jsonl` 只存待送达的 `items`；`notify.json` 只存每个 peer 的开关。

## 2. 注入契约（#68 插件 index 接线）

```js
import { createNotifyService } from './src/notify.mjs'

const notify = createNotifyService({
  account: { id: 'acct-1', owner: 'o9cq...@im.wechat' },
  sender,                                        // #71 OutboundSender
  // 可选：账号服务持久化的 lastInboundAt；收到入站后优先调用 notify.markInbound(peer)
  lastInboundAt: (peerKey) => accountService.lastInboundAt(peerKey) ?? null,
  config: {
    enabled: true,
    windowMs: 86_400_000,
    onTurnEnd: false,          // 001 §7/§12：事件推送默认关
    onError: false,
    summaryOnNextInbound: true,
    quietHours: '23:00-07:00', // 只静默事件推送
  },
  logger,
})

const detachBridge = notify.attachBridge(bridge)   // 006 §4 事件
const detachContext = notify.attachContext(ctx)    // agent/error + agent/request-error
// 卸载：detachBridge(); detachContext(); await notify.close()
```

### 2.1 入站接线顺序（重要）

```js
// InboundRouter：解析、去重、allowlist 之后
accountService.markInbound(accountId, peerUserId, now) // 持久化 lastInboundAt
accountService.setContextToken(peer, message.context_token)
notify.markInbound(peer, now)                          // 内存快照，保证窗口立即打开
await notify.deliverPending(peer)                      // 补发上一次超窗汇总
// 然后再走命令/桥/模型
```

- `markInbound()` 只写内存，不落盘；持久化归账号服务（#68）。两者都调用时以内存快照优先。
- `deliverPending()` 必须在 `lastInboundAt` / `context_token` 更新之后调用，否则补发会被窗口判定拦下
  或使用旧 token。
- 仅对通过 allowlist 的 peer 补发；陌生 peer 不触发任何发送。

### 2.2 工具面适配

`registerWeixinTools` 的 runtime（010 §2）这样接：

```js
runtime.sendText = (account, peerUserId, text) =>
  notify.sendText(`${account.id}:${peerUserId}`, text)
runtime.sendMedia = (account, peerUserId, item) =>
  notify.sendMedia(`${account.id}:${peerUserId}`, item)
runtime.pending = async (accountId) => sender.pending()   // 在途发送；待送达另见 §4.3
```

返回值与 #71 一致（`ok/segments/delivered/queued/messageIds/errors`）；超窗时
`{ ok:false, queued:1, reason:'window-expired' }`，工具层会原样回给模型，模型可告诉用户「已入待送达」。
参数/权限错误仍然直接抛（工具层自己负责）。

### 2.3 `/notify on|off`

命令层返回 `{ action:'notify/set', peer, enabled }`（009 §3），index 执行：

```js
await notify.setTurnEndNotify(peer, enabled)
await sender.sendText(peer, formatNotifyReply(enabled))
```

开关按 peer 持久化到 `$DSH_HOME/weixin/notify.json`（0600，原子写）；没有记录的 peer 回落到
`config.onTurnEnd`。错误推送没有 per-peer 开关，只有 `config.onError`。

## 3. 窗口判定

```js
evaluateWindow({ lastInboundAt, now, windowMs }) // 纯函数，便于测试
// { state:'open'|'expired'|'unknown', open, remainingMs, lastInboundAt, windowMs }
```

- 窗内：`lastInboundAt + windowMs > now`。
- 恰好 24h：**已超窗**（严格大于才算窗内）。
- `lastInboundAt` 缺失/损坏：`unknown`，**尝试发送一次**，由服务端的失败路径决定是否入队；
  不伪造时间，也不把未知当成「肯定超窗」而静默丢消息。
- `windowMs` 默认 24h（001 §7 的社区口径）；T5 实测确认首次失败时间后可调配置。
- `notify.window(peer)` 返回同一结构；设置页/`/status` 的窗口剩余秒数应优先用它（含 `markInbound` 快照）。

## 4. 超窗队列与补发

### 4.1 入队

超窗时不发 iLink 请求、不重试，直接向 #71 的同一份队列追加：

```json
{
  "id": "<uuid>", "accountId": "acct-1", "peer": "acct-1:o9cq...@im.wechat",
  "toUserId": "o9cq...@im.wechat",
  "items": [{ "type": 1, "text_item": { "text": "..." } }],
  "contextToken": null, "clientId": null, "runId": null,
  "reason": "window-expired", "attempts": 0,
  "createdAt": 1796000000000,
  "lastError": { "code": "WINDOW_EXPIRED", "message": "no inbound for more than 24h" }
}
```

- 文件仍是 `$DSH_HOME/weixin/logs/undelivered.jsonl`（目录 0700、文件 0600），与 #71 共用；
  `NotifyService` 复用 `sender.undeliveredStore`，**不另开写者**。
- #71 的重启续发会跳过 `reason:'window-expired'`（自动续发会绕过窗口判定）；这类记录只由本模块补发/删除。
- 设置页「待送达」直接读 `sender.undelivered()`，按 `reason` 区分「发送失败」与「超窗未送达」。

### 4.2 补发汇总

`deliverPending(peer)`：

1. 取该 peer 的 `window-expired` 记录，按 `createdAt` 升序；
2. 窗口仍关（`lastInboundAt` 没更新）→ 返回 `skipped:'window-closed'`，不改队列；
3. 取前 `summaryMaxRecords` 条（默认 20）拼一条汇总：

   ```
   📬 有 3 条主动消息超出 24h 窗口未送达，汇总如下：
   1. 12-01 08:00 · 今日早报…
   2. 12-01 09:15 · [图片]
   3. 12-01 10:02 · 提醒：下午开会
   …另有 1 条，详见设置 → 微信 → 待送达。
   （补发汇总可在设置 → 微信 → 通知关闭）
   ```

4. 用 `sender.sendText` 发送（不再做窗口判定，因为刚收到用户消息）；
5. 发送成功 → 从队列删除这批记录，返回 `{ delivered:true, count, removed }`；
6. 发送失败但已被 sender 入队 → 汇总本身成为待送达项，删除原记录，避免下次重复汇总；
7. 发送失败且未入队 → 保留原记录，下次发言再试。

**去重**：`deliverPending` 按 peer 串行；成功后删除记录，所以同一批记录不会被第二次补发。只汇总
`window-expired`，不碰 `send-failed`（后者的重试归 #71）。`summaryOnNextInbound=false` 时完全跳过补发，
记录留在「待送达」。

### 4.3 设置页

- 待送达列表：`await sender.undelivered()`，展示 `reason`、`createdAt`、文本/媒体类型（已脱敏 id）。
- 条数：`sender.undeliveredCount()`；在途队列：`sender.pending()`。
- 关闭补发：`notify.summaryOnNextInbound=false`，只影响补发，不影响超窗入队与展示。

## 5. 事件推送（默认关）

### 5.1 回合结束

`attachBridge(bridge)` 订阅 006 §4 的 `turn-start` / `assistant-end` / `tool-progress` /
`turn-end` / `turn-idle`：

- 按 `runId` 累积本回合最后一条 assistant 文本（最多 3 段、每段 ≤2,000 字）与已结束工具的 `callId` 数；
- `turn-idle` 时发一条（≤2,000 字）：

  ```
  ✅ 回合 #3 完成 · 用时 12.4s · 5 个工具
  <最终回复的首行摘要（≤200 字）>
  ```

- `turn-end.reason === 'error' | 'aborted'` 不发成功通知（错误由 §5.2 负责，取消不打扰）；
- 同一 `runId` 只发一次；`/notify off` 的 peer 不发；静默时段不发也不入队。

### 5.2 错误

`attachContext(ctx)`：

- `agent/error` 是 dsh 0.2.3-alpha.3（子模块 `477b4f4`）中「回合/步骤失败」的 **emit** 事件，用它做错误推送：

  ```
  ❌ 回合 #3 失败：RATE_LIMIT · 服务暂时不可用
  ```

- `agent/request-error` 是**模型重试 waterfall**（监听器可以返回 `{kind:'retry'}` 改变重试决策）。
  本模块只把它当观察者记录结构化的 `failure.code/message`，**绝不返回值**，不干预重试；最终失败由
  `agent/error` 推送。因此本模块不会在可重试的中间失败上误报。
- 只推微信来源的 agent：用 `attachBridge` 维护的 `sessionId → peer` 映射；非微信会话（web/其他来源）忽略。
- 同 `(peer, turn, step)` 只推一次；错误文本过 redactor（Bearer / `sk-` / token 赋值 / PEM），截断 300 字。

### 5.3 静默时段

`notify.quietHours` 形如 `"23:00-07:00"`（可跨午夜；非法值=不静默），按 **宿主本地时间** 判定。
只静默 §5 的事件推送；工具/定时任务的显式发送不会被静默丢弃（它们是用户/任务的明确动作）。

## 6. 定时任务配方（早报）

dsh 的 schedule 把到期任务作为 **follow-up 消息投递回它自己的会话**；`target` 只有
`this_session` / `new_once` / `new`，**不能指定任意微信会话或 peer id**。因此正确做法是：

1. 任务在自己的会话里跑；
2. 到点后由该会话的 agent 调 `wechat_send_text`（全局注册，任何会话可见）；
3. `NotifyService` 在工具调用时做窗口判定、超窗入队。

### 6.1 可执行配方（每天 08:00）

在任意 dsh 会话里对模型说「按下面参数创建定时任务」，或直接让模型调：

```js
schedule_create({
  target: 'new_once',
  title: '每日早报',
  prompt: [
    '生成今天的早报：天气、日程、待办，控制在 300 字以内。',
    '生成后调用 wechat_send_text 发给主人（to="owner"）。',
    '如果工具返回 queued:true，说明超出 24h 窗口；不要重试，在结果里说明已进入待送达。',
  ].join('\n'),
  daily: { time: '08:00:00', time_zone: 'Asia/Shanghai' },
})
```

### 6.2 先试跑一次（2 分钟后）

```js
schedule_create({
  target: 'new_once',
  title: '早报试跑',
  prompt: '生成一条测试早报，并用 wechat_send_text 发给主人',
  after_seconds: 120,
})
```

### 6.3 查看/删除

```js
schedule_list()
schedule_delete({ id: '<schedule id>' })
```

### 6.4 注意

- `target` 不是收件人：不要写微信 peer id、手机号或 `owner`；它只决定任务在哪个会话里跑。
- 不同 dsh 版本的 `schedule_create` schema 可能没有 `target` 字段（0.2.3-alpha.3 的
  `docs/tool-catalog.md` 只有 `prompt/title` + 时间参数）。没有该字段时省略 `target`，任务绑定创建它的
  会话；语义仍然正确，**不要 monkey-patch 或用别的参数模拟**。
- 早报是主动推送，必须接受 24h 窗口：超出窗口时消息不会硬发，而是进入「待送达」，等主人下次发言汇总补发。
- `prompt` 里明确「用 `wechat_send_text` 发给主人」，否则任务只在它自己的会话里产出文本，不会推到微信。

## 7. 配置项

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `notify.enabled` | bool | true | 通知服务总开关；关=事件推送/补发不动，`sendText` 返回 `DISABLED` |
| `notify.windowMs` | int | 86400000 | 主动推送窗口；T5 实测后可调 |
| `notify.onTurnEnd` | bool | false | 回合完成推送默认值；`/notify on\|off` 按 peer 覆盖 |
| `notify.onError` | bool | false | 回合失败推送（全局；001 §7 事件推送默认关） |
| `notify.summaryOnNextInbound` | bool | true | 下次发言补发超窗汇总 |
| `notify.summaryMaxRecords` | int | 20 | 单条汇总最多列几条；其余留到下次发言 |
| `notify.summaryMaxChars` | int | 2000 | 汇总/事件文案上限（2000 字硬上限内） |
| `notify.quietHours` | string? | 空 | `"23:00-07:00"`；只静默事件推送 |

## 8. 测试

```bash
node --test dsh-weixin/packages/dsh-weixin/test/notify.test.mjs
node --test dsh-weixin/packages/dsh-weixin
```

覆盖：窗口边界（窗内/恰好超窗/未知）、静默时段跨午夜与非法值、窗内直发、超窗文本/媒体入队且无 iLink 请求、
`markInbound` 打开窗口、补发汇总与二次补发去重、补发开关、窗口仍关不补发、单条汇总上限、`/notify` 持久化与
跨实例读取、静默时段只静默事件、`attachBridge` 回合摘要、`agent/error` 只推微信会话且 redactor 生效、
默认关、sender 重启跳过 `window-expired`、状态文件 0600/损坏容错。测试不联网、不依赖 harness。

## 9. 遗留 / 上游依赖

1. **#68 插件 index**：按 §2 接线（account/sender/store/config、入站顺序、`/notify` action、卸载 detach）。
   本 issue 只交付独立模块与契约，不写 index。
2. **#75 设置页**：待送达列表读 `sender.undelivered()`；窗口剩余读 `notify.window(peer)`；开关写
   `setTurnEndNotify` / config。第三方插件不能新增 Remote，仍按 008 的 connector/settings 方案。
3. **#72 媒体**：`sendMedia(peer, item)` 只接收已上传的 iLink item；超窗时整条 item 入队，汇总只显示
   `[图片]/[文件]/…`，不会重传原媒体。
4. **真机 T5**：24h 边界、超窗错误码（`-2` 等）与补发时机需扫码后实测；本 issue 的单测不联网，
   无法证明服务端窗口与社区口径完全一致。
5. **`agent/request-error` 口径**：issue 文字把它列为错误推送源，但它在 dsh 0.2.3-alpha.3 是重试
   waterfall；实际失败通知走 `agent/error`（见 §5.2）。若后续 dsh 版本改了事件语义，先改本文再改代码。
6. **`schedule target`**：不同 dsh 版本对 `target` 的暴露不同（§6.4）；不自行实现调度器，也不改
   `deepseek-harness/`。
