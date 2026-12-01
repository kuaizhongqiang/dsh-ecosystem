# 005 入站解析与媒体落盘契约（issue 03 / #69）

> 本文是实现契约，不是协议笔记：协议字段以 [002-ilink-protocol.md](002-ilink-protocol.md) §4 为准，
> 安全约束以 [003-security.md](003-security.md) 为准。实现位于
> `packages/dsh-weixin/src/inbound/`（纯 Node ESM，无网络单测）。
> 与 001/002/003 冲突时以那三份为准，本文只补「归一化模型」这一层。

## 1. 数据流与不变量

```
getupdates 响应
  └─ ret != 0 ? 丢弃本批（不推进游标）
  └─ 逐条 message：
       message_type 非用户消息（2=BOT）        → 忽略
       message_id 已见（去重库）                → 忽略
       item_list 归一化                          → InboundMessage
       图片/语音/文件/视频：CDN 下载 + AES-128-ECB 解密 + 大小限制 + 落盘
       交付 onMessage（会话桥/排队）              → 成功后才记入去重库
  └─ 整批全部交付成功 / 或本批无消息 → 才写 get_updates_buf
```

不变量：

1. **游标最后推进**：只有整批消息交付成功后才 `cursor.set(get_updates_buf)`；中途抛错（进程崩溃、
   会话桥失败）时游标保持旧值，下一轮会重新拉到这批消息。
2. **至少一次 + 去重**：重放的消息按 `message_id` 丢弃；去重记录在 `onMessage` 成功之后写入，
   因此崩溃窗口只会造成「重复交付」而不会「丢消息」（崩溃在交付后、去重落盘前）。
3. **单条媒体失败不阻断消息**：下载失败、超限、解密失败都降级为带 `error` 的附件条目，
   文本/其余附件照常交付，消息本身不丢。
4. **失败不记去重**：只有 `onMessage` 成功才 `remember(message_id)`，否则下一轮重试。

## 2. 归一化模型（InboundMessage）

`normalizeMessage(rawMsg, { accountId })`：

```js
{
  id: '100000000000000001',        // message_id；缺失时取首个 item.msg_id，再缺为 null
  accountId: 'acct-1',
  messageType: 1,
  fromUserId: 'o9cq...@im.wechat',
  toUserId: 'xxx@im.bot',
  timestamp: 1796000000000,        // create_time_ms；缺失为 null
  contextToken: '...',             // 原样保留，供出站回带
  items: [ /* 见 §2.1，顺序与 item_list 一致 */ ],
  text: '纯文本部分（含语音转写，按 \n 连接）',
  body: '给模型的正文：文本/转写 + 媒体占位符（[图片] 等），按 item_list 顺序',
  hasMedia: true
}
```

### 2.1 item 归一化

| 原始 type | 归一化 `kind` | 字段 |
|---|---|---|
| 1 文本 | `text` | `text` |
| 2 图片 | `image` | `media`（CDN 引用）、`aesKey`（优先 `image_item.aeskey` 的 hex，其次 `media.aes_key`） |
| 3 语音 | `voice` | `text`（服务端转写）、`media`、`encodeType`、`sampleRate` |
| 4 文件 | `file` | `media`、`name`（原始 `file_name`，落盘前做 basename 清洗） |
| 5 视频 | `video` | `media` |
| 其它 | `unsupported` | `itemType` |

`media` 引用统一为 `{ encryptQueryParam, aesKey, fullUrl, encryptType }`；
同时接受上游 JSON 的 snake_case 与 Octop/设计文档里出现的 camelCase 别名。
`text_item` / `image_item` 等载荷缺失时按空对象处理，不抛错。

语音有服务端转写文本时**不下载媒体**，`items[i].text` 即转写；没有转写才走 §3 的 silk 落盘。

## 3. 媒体下载与落盘

### 3.1 路径与命名

```
$DSH_HOME/weixin/media/<account>/<date>/<messageId>-<n>-<safeName>
```

- `<date>` = `create_time_ms` 的 **UTC** 日期 `YYYY-MM-DD`；无时间戳用当前时间。
- `<account>`、`<messageId>` 经安全化（仅 `A-Za-z0-9._@-`，去首部点号，≤64 字符）。
- `<safeName>`：原文件名先规范化 `\` 为 `/` 再取 basename，去掉控制字符与路径分隔符，
  拒绝 `.`/`..`，长度 ≤120；图片/视频/语音用固定名（`image.png`、`video.mp4`、`voice.wav`/`voice.silk`），
  文件保留原扩展名。最终 `path.resolve(dir, name)` 必须仍在 `<date>` 目录内。
- 文件以 `0600` 写入，目录 `0700`。

### 3.2 下载与解密

- URL：优先 `media.full_url`；否则 `https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=<urlencoded>`。
  只接受 `http(s)`。
- `aesKey` 三种线上编码都支持（与上游/Octop 互证）：
  - 32 位 hex 字符串（`image_item.aeskey`）；
  - base64(16 字节原始 key)；
  - base64(32 位 hex 字符串)。
- 算法 **AES-128-ECB + PKCS7**（Node `aes-128-ecb` 默认）。
- 大小上限默认 **25 MiB**（002 §4 / 003），可配置；先看 `Content-Length`，流式读取时累计超限立即
  `cancel()` 并抛 `MEDIA_TOO_LARGE`。
- 无 key 的图片按明文下载（上游 `downloadPlainCdnBuffer` 行为）；文件/视频/语音无 key 视为失败。
- 解密失败（长度非 16 倍数、坏 padding）抛 `DECRYPT_FAILED`，不落盘乱码。

### 3.3 语音

无转写时：下载/解密 silk → 尝试 `silk-wasm` 转 wav（可选依赖，运行期动态 import；
未安装或解码失败不报错）→ 成功落 `voice.wav`，失败落原始 `voice.silk`；
两者都标记 `transcoded: true/false`。转码实现可注入（单测不依赖 silk-wasm）。

### 3.4 降级结果

附件解析失败时返回 `{ kind, error, name? }`，`error` 取值：

| code | 含义 |
|---|---|
| `MEDIA_MISSING` | item 没有 CDN 引用（也没有可下载的 URL） |
| `MISSING_AES_KEY` | 非图片媒体缺 key |
| `INVALID_AES_KEY` | key 无法解析成 16 字节 |
| `MEDIA_TOO_LARGE` | 超过大小上限 |
| `MEDIA_DOWNLOAD_FAILED` | HTTP 非 2xx / 网络错误 |
| `DECRYPT_FAILED` | AES 解密失败 |
| `MEDIA_WRITE_FAILED` | 写盘失败（目录不可写/磁盘满等） |

成功附件字段：`{ kind, path, name, mediaType, size, decrypted, transcoded? }`。
`body` 中的占位符不因失败而删除；下游据此告知用户「媒体不可用」。

## 4. 去重与游标

- 去重键 = `message_id`；缺失时取首个 `item.msg_id`；仍缺失则不去重（协议正常会给）。
- 去重库：`createDedupeStore({ file, maxEntries = 2000 })`，默认路径建议
  `$DSH_HOME/weixin/inbound/seen-<account>.json`（0600，原子写 tmp+rename）；
  只保留最近 `maxEntries` 条，文件损坏时告警并从空开始（宁可重放，不丢）。
- 游标：`processUpdates(resp, { cursor, onMessage, ... })`；`cursor.set(buf)` 只在本批所有消息
  `onMessage` 成功后调用；`ret != 0`、空 `get_updates_buf`、交付抛错都不推进。
- 去重库负责跨重启重放；游标顺序负责进程内崩溃不丢消息。

## 5. 模块与测试

```
packages/dsh-weixin/src/inbound/
├── parse.mjs       # item/message 归一化（纯函数）
├── media.mjs       # AES、CDN 下载、大小限制、文件名、落盘、语音转码
├── dedupe.mjs      # message_id 去重（可持久化）
├── pipeline.mjs    # 批处理 + 游标顺序 + 失败降级/抛错
└── index.mjs       # 导出
```

测试（不触网，`node --test`）：

```bash
node --test dsh-weixin/packages/dsh-weixin/test/*.test.mjs
```

`package.json` / `pnpm test` 装配归 issue 02（插件骨架）；本模块只依赖 `node:` 内置模块，
运行时统一纯 ESM `.mjs`、无构建（与 001 §11 一致），后续由 host 入口 import，不自行 monkey-patch dsh。
