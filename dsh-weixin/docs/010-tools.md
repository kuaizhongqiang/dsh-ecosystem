# 010 工具面契约（issue 08 / #74）

> 设计口径以 [001-design.md](001-design.md) §7 §8 为准，安全以 [003-security.md](003-security.md) §6 为准。
> 实现：`packages/dsh-weixin/src/tools.mjs`，纯 Node ESM、无构建、无网络单测。
> 本文只补「工具层 ⇄ 账号/会话存储/出站/媒体」这一层的注入契约与拒绝规则，不改变 001 的语义。

## 1. 模块边界

```
dsh 任意会话 ──► ctx.tools.register(4 个原生工具)
                        │
                        ▼
                 src/tools.mjs（本 issue）
                 ├─ 账号选择 / owner 兜底
                 ├─ recipient 已知 chat 校验
                 ├─ 本地路径 realpath 白名单 / 大小上限
                 ├─ 文本凭据模式拦截
                 └─ 调用注入的 runtime：
                      sendText / sendMedia / chats / accounts / status / pending
```

- 工具层**不直接发 `sendmessage`**，也不做加密上传：发送走 #71 的 `OutboundSender`，媒体上传走 #72；
  插件 index（#68）负责把两者适配成 §2 的 `runtime`。
- 工具层**只读**会话映射（#70 的 `PeerStateStore`）来判定「已知 chat」，不写映射、不碰 token。
- 工具注册在插件作用域的 `ctx.tools` 上，因此**所有 dsh 会话可见**（001 §8）；单个 agent 的可见性由
  preset/restriction 决定，本模块不额外 restrict。
- 设置在 `enabled=false` 时仍注册工具（便于会话里解释为什么不可用），但发送调用直接报错 `DISABLED`。

## 2. 注入的 runtime（#68 适配）

```js
registerWeixinTools(ctx, {
  runtime: {
    // 账号只读视图；owner 是扫码绑定的 ilink_user_id。
    async accounts() {
      return [{
        id: 'acct-1',
        owner: 'o9cq...@im.wechat',
        status: 'connected',          // connected | reconnecting | needs-login | disabled | unknown
        lastInboundAt: 1796000000000, // ms；null/缺省=未知
        default: true,                // 可选；多账号时默认账号
        label: '我的微信',            // 可选；仅展示
      }]
    },
    // 该账号见过的 chat（来自 PeerStateStore），owner 由工具层自动补上。
    async chats(accountId) {
      return [{ peerUserId: 'o9cq...@im.wechat', lastActiveAt: 1796000000000 }]
    },
    // #71 sendText 的适配；返回 { ok, messageId, messageIds, segments, delivered, queued, error? }。
    // #77 起建议包一层 notify.sendText(peer, text)：先做 24h 窗口判定，超窗返回 queued:true 而不发 iLink。
    async sendText(account, peerUserId, text, { signal }) {},
    // #72 上传 + #71 发送的适配；media = { path, kind, size } 或 { url, kind }。
    async sendMedia(account, peerUserId, media, { signal }) {},
    // #71 sender.pending() / undeliveredCount()。
    async pending(accountId) { return 0 },
    // 可选：覆盖 accounts() 里的连接/窗口字段。
    async status(account) {
      return { connection: 'connected', windowRemainingMs: 86123456 }
    },
  },
  config: {
    enabled: true,
    workspace: '/home/me/.dsh/weixin/workspace',
    dshHome: '/home/me/.dsh',
    mediaMaxBytes: 26214400, // 25 MiB
    mediaRoots: undefined,   // 缺省 = workspace + DSH_HOME + os.tmpdir()
    windowMs: 86400000,      // 001 §7 的 24h 主动推送窗口
    blockSecrets: true,      // 003 §6，默认开
    now: Date.now,
  },
})
```

`registerWeixinTools()` 返回一个幂等 disposer；`createWeixinTools(options)` 返回 4 个未注册的
`ToolDefinition`（测试与自定义注册用）。`ctx.tools.register()` 失败时工厂本身不吞错。

## 3. 账号与 recipient

- `account?` 缺省：取 `accounts()` 里 `default: true` 的账号，否则取第一个；没有账号报 `NO_ACCOUNT`。
- `account` 只接受精确 id；未知 id 报 `UNKNOWN_ACCOUNT`。
- `to?` 缺省或等于字符串 `owner`：发给该账号的 `owner`；owner 为空报 `NO_OWNER`。
- `to` 非空时先去掉可选的 `${accountId}:` 前缀（前缀必须等于选中账号），再要求它属于
  `owner ∪ chats()`；否则报 `UNKNOWN_RECIPIENT`，**不发送**。禁止任意 id，符合 003 §6。
- `list_chats` 只返回脱敏 id；把该脱敏值原样作为 `to` 时，若它唯一匹配一个已知 chat 则允许发送，
  多个 chat 同前缀时报 `UNKNOWN_RECIPIENT`（不允许歧义匹配）。
- 发送结果原样返回 `ok / messageId / messageIds / segments / delivered / queued / error`。文本超过 2,000 字由
  #71 切分，可能得到多个 `messageIds`。

## 4. `wechat_send_media` 的本地路径白名单

1. `path` 与 `url` 必须且只能给一个；同时给或都不给报 `INVALID_MEDIA_SOURCE`。
2. 本地路径先按 `path.resolve(workspace, path)` 解析（相对路径相对 workspace），再 `realpath()`；
   **realpath 后**必须落在某个允许根内，否则报 `PATH_NOT_ALLOWED`。`..` 与符号链接逃逸都在这一步被拒。
3. 允许根：`workspace`、`$DSH_HOME`、系统临时目录；`config.mediaRoots` 可覆盖（设置页/测试）。
   根自身不存在时跳过；`config.mediaRoots` 全部不可用时任何路径都拒绝。
4. 必须是普通文件（`stat().isFile()`），且 `size <= mediaMaxBytes`；否则报
   `MEDIA_NOT_FOUND` / `MEDIA_NOT_A_FILE` / `MEDIA_TOO_LARGE`。
5. `kind?` 取值 `image|file|video|voice`；缺省按扩展名推断（jpg/png/gif/webp → image，
   mp4/mov/m4v → video，wav/silk/mp3/ogg → voice，其余 → file）。
6. `url` 只接受 `http:`/`https:`、无 userinfo、非 localhost/私网字面量；否则报 `INVALID_URL`。
   URL 的大小/重定向/抓取限制由 #72 的下载器负责，工具层只做入口校验。

## 5. 文本与媒体返回

- 文本发送前扫描常见凭据格式（`sk-…`、`Bearer …`、PEM 私钥头、`bot_token: …`）；命中即报
  `SENSITIVE_CONTENT`，不发送（003 §6，默认开，可用 `blockSecrets:false` 关闭）。
- 空文本 / 纯空白报 `INVALID_ARGUMENTS`。
- 期望内的发送失败（例如进入 undelivered 队列）返回 `ok:false` + `queued:true` + `error`，
  模型可以如实告诉用户「已入队待送达」；参数/权限/路径错误直接抛 `WeixinToolError`。

## 6. `wechat_list_chats`

- 汇总所有账号的 `chats()`，自动补 owner，按 `lastActiveAt` 倒序取最近 20 个。
- 每个 chat 只输出**脱敏 id**（保留 `@` 前的 4 个字符，如 `o9cq***@im.wechat`）、`account`、
  `isOwner`、`lastActiveAt`（ms）。不输出完整 peer id、昵称、消息正文。
- 模型可以直接把列表里的脱敏 id 作为 `to`（唯一匹配时工具层会还原到已知 chat）；`owner` 始终是
  默认别名。列表本身不提供完整 peer id，无法据此构造任意收件人。

## 7. `wechat_status`

- 每个账号输出：`id`、`label`、`status`（连接状态）、`owner`（脱敏）、`lastInboundAt`、
  `windowRemainingMs`、`queueLength`（#71 `pending()`）。
- `windowRemainingMs` 优先取 runtime 的 `status()`；缺省按
  `max(0, lastInboundAt + windowMs - now)` 计算，`lastInboundAt` 未知时为 `null`。
- 不输出 token、Authorization、二维码、完整 `ilink_user_id`、日志内容。

## 8. 工具清单与描述

| 工具 | 参数 | 输出 |
|---|---|---|
| `wechat_send_text` | `text`（必填）、`to?`、`account?` | `{ ok, messageId, messageIds, segments, delivered, queued, error? }` |
| `wechat_send_media` | `path?`\|`url?`、`kind?`、`to?`、`account?` | 同上 |
| `wechat_list_chats` | — | `{ count, chats[] }` |
| `wechat_status` | — | `{ enabled, accounts[] }` |

描述保持一句话（进系统提示的工具目录），细节写进参数描述与本文。

## 9. 测试与遗留

```bash
node --test dsh-weixin/packages/dsh-weixin/test/tools.test.mjs
```

覆盖：默认 owner、已知/未知 recipient、账号选择、`..` 与 symlink 逃逸、合法文件、大小上限、
URL/kind、凭据拦截、list_chats 脱敏与截断、status 窗口/队列、4 个工具注册与 disposer。测试不联网、
不依赖 harness。

遗留（依赖尚未合入 main 的 issue）：

- 插件 index / 账号服务 / `OutboundSender` 实例属 #68；媒体加密上传属 #72；本 issue 只提供
  `runtime` 契约与工具层，**不 mock** 它们的内部行为，也不 monkey-patch 上游 seam。
- 工具在所有会话可见的最终接线由 #68 在插件 `apply` 里调用 `registerWeixinTools(ctx, …)` 完成。
- 设置页的总开关 / 「仅 owner 会话可用」属 #75；本模块只消费 `config.enabled`。
