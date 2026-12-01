# 002 iLink（微信 ClawBot）协议笔记

> 来源：腾讯官方 npm 包 `@tencent-weixin/openclaw-weixin`（作者 Tencent，MIT，v2.4.10 / 2026-10-10）与 Octop 的 Python 实现（`octop_gateway/channels/weixin/*`）互证；带「待实测」的条目必须在真机扫码后验证并回写本表。

## 1. 基本事实

| 项 | 值 |
|---|---|
| Base URL（默认） | `https://ilinkai.weixin.qq.com`（登录返回的 `baseurl` 可能不同，**以返回值为准**） |
| CDN | `https://novac2c.cdn.weixin.qq.com/c2c` |
| 协议 | HTTP/JSON，无 SDK 依赖 |
| bot 身份 | `xxx@im.bot`；用户 `xxx@im.wechat` |
| 会话类型 | **仅单聊**（官方插件 `capabilities.chatTypes: ["direct"]`），无群、不能被他人添加 |
| 历史消息 | **无 API**，只有 `get_updates_buf` 游标 |
| 主动推送 | 客服式窗口（社区口径：最后一条用户消息后 24h；实测确认） |

## 2. 鉴权与登录

```
POST /ilink/bot/get_bot_qrcode?bot_type=3
     body: { local_token_list: [<本机已登录 bot token…，最多 10 个，可空>] }
     → { qrcode, qrcode_img_content }            // qrcode_img_content 是二维码内容/链接

GET  /ilink/bot/get_qrcode_status?qrcode=<qrcode>[&verify_code=<数字>]
     （长轮询 ~35s，可重复；网络错误/超时按 wait 继续）
     → { status, bot_token?, ilink_bot_id?, baseurl?, ilink_user_id?, redirect_host? }
```

`status` 全集与处理：

| status | 含义 | 处理 |
|---|---|---|
| `wait` | 未扫码 | 继续轮询（1s 间隔） |
| `scaned` | 已扫码待确认 | 提示「正在验证」；若带过 verify_code 则清掉暂存 |
| `need_verifycode` | 需要手机上的数字 PIN | 询问用户输入 → 带 `verify_code` 再轮询 |
| `verify_code_blocked` | PIN 多次错误 | 提示稍后再试，刷新二维码（计入刷新次数） |
| `scaned_but_redirect` | IDC 重定向 | 用 `redirect_host` 切换轮询 baseUrl 后继续 |
| `expired` | 二维码过期 | 自动刷新（最多 3 次），超过即失败 |
| `binded_redirect` | 该微信已绑定过本 bot | 视为「已连接」，token 仍可用（不要报错） |
| `confirmed` | 确认成功 | 保存 `bot_token`/`ilink_bot_id`/`baseurl`/`ilink_user_id`（owner） |

其它约束：
- 本地二维码有效期 **5 分钟**，过期自动刷新，最多 **3 次**；设置页「刷新二维码」= 重新 `get_bot_qrcode`。
- `qrcode_img_content` 才用于展示（不是 `qrcode`，后者是不透明轮询 token）。
- 首次绑定会产生独立 bot 身份（`xxx@im.bot`），扫码的微信用户即 owner。

- 扫码确认后持久化 `bot_token` + `ilink_bot_id` + `baseurl`；`binded_redirect` 表示该微信已绑定过此 bot，token 仍可用（不算失败）。
- 二维码有效期有限，过期需重新获取；设置页「刷新二维码」即重新走一次。
- 每个请求固定头：

```
Content-Type: application/json
AuthorizationType: ilink_bot_token
Authorization: Bearer <bot_token>
X-WECHAT-UIN: base64("<随机 uint32 的十进制字符串>")   # 官方实现；Octop 用 4 字节大端，两者实测均可用
iLink-App-Id: bot
iLink-App-ClientVersion: <自身版本号编码成的整数>
```

- `X-WECHAT-UIN` 每次请求都要重算；不要设 `Content-Length`（Node 24/undici 会拒绝，官方插件 2.4.2 的修复）。
- 每个请求都带 `base_info: { channel_version: <自身版本，如 "2.4.10">, bot_agent?: "<UA 风格标识，≤256B>" }`；
  `channel_version` 是客户端版本号，不是协议版本，填自身版本即可。

## 3. 收发

### 收

```
POST /ilink/bot/getupdates
{ "get_updates_buf": "<游标，首次空串>", "base_info": { "channel_version": "2.2.0" } }
→ { ret, msgs: WeixinMessage[], get_updates_buf, longpolling_timeout_ms }
```

- 服务端 hold 约 35s；空闲超时不是错误，重新发起即可。
- `get_updates_buf` **必须持久化并在下次带回**，否则重复/漏消息。
- 只处理 `message_type == 1`（用户消息）；`message_type == 2` 是 bot 自己发的。

### 发

```
POST /ilink/bot/sendmessage
{ "msg": {
    "from_user_id": "", "to_user_id": "<peer>", "client_id": "<uuid>",
    "message_type": 2, "message_state": 2,
    "context_token": "<入站消息带来的 token>",     // 关键
    "run_id": "<可选：一次回合的 id，用于把进度消息关联到同一回合>",
    "item_list": [ { "type": 1, "text_item": { "text": "..." } } ]
  },
  "base_info": { "channel_version": "2.2.0" } }
→ { ret, errcode, errmsg, message_id, context_token }
```

- **`context_token` 必须原样回带入站消息里的值**；响应可能返回新 token，要覆盖保存（按 账号+peer 持久化，重启后仍能主动发）。
- 文本单条上限约 **2,000 字符**（社区实测），超出需切分。
- `client_id` 用于去重/幂等，建议每发一条新生成。

## 4. 消息内容

`item_list[].type`：

| type | 含义 | 结构 |
|---|---|---|
| 1 | 文本 | `text_item.text` |
| 2 | 图片 | `image_item.media{aesKey,encryptQueryParam,encryptType}` 或 `url` |
| 3 | 语音 | `voice_item.media…` + `voice_item.text`（服务端转写，silk） |
| 4 | 文件 | `file_item.media…` + `fileName` |
| 5 | 视频 | `video_item.media…` |
| 11 | 工具开始（进度） | `tool_call_start_item: { tool_name, tool_call_id }` + `is_completed: false` |
| 12 | 工具结束（进度） | `tool_call_result_item: { tool_name, tool_call_id, status }` + `is_completed: true` |

### 4.1 工具进度气泡（type 11/12，产品级体验的关键）

官方插件在模型调用工具时会给用户发「正在执行 <工具>」的气泡，而不是干等 typing：

```
{ "type": 11, "create_time_ms": <now>, "is_completed": false,
  "tool_call_start_item": { "tool_name": "bash", "tool_call_id": "call_00_xxx" } }
{ "type": 12, "create_time_ms": <now>, "is_completed": true,
  "tool_call_result_item": { "tool_name": "bash", "tool_call_id": "call_00_xxx", "status": "completed|failed|blocked|unknown" } }
```

- 与 `run_id` 配合，客户端可把同一回合的进度折叠；发送时同样要带 `context_token`。
- 我们的产品默认开启（每回合最多显示前 3 个工具，之后合并成一条「仍在执行…」，避免刷屏/限流）。
- 注意：这属于「进度气泡」，不是流式正文；正文仍用 type 1 文本分段。

### 4.2 媒体算法（逐字段核实自官方实现，照做即可）

**出站（本地文件 → 微信）**

1. 读明文：`rawsize = bytes.length`；`rawfilemd5 = md5(明文).hex`；
   `filesize = ceil((rawsize+1)/16)*16`（PKCS7 补齐后长度）。注意：`rawsize` 恰为 16 的整数倍时
   PKCS7 会补满一整块；官方实现是 `aesEcbPaddedSize = Math.ceil((rawsize+1)/16)*16`，
   不要写成 `ceil(rawsize/16)*16`。
2. 生成 `filekey = randomBytes(16).hex`（32 字符）；`aeskey = randomBytes(16)`（**hex 字符串** 32 字符，上传时用 hex）。
3. `POST /ilink/bot/getuploadurl`：`{ filekey, media_type, to_user_id, rawsize, rawfilemd5, filesize, no_need_thumb: true, aeskey: <hex> }`。
   响应给 `upload_full_url`（优先）或 `upload_param`。
4. 加密：`AES-128-ECB(aeskey, PKCS7 补齐)`。上传到 CDN 用 **POST**（不是 PUT）：
   - URL：`upload_full_url`，否则 `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(upload_param)}&filekey=${filekey}`
   - 头：`Content-Type: application/octet-stream`；Body：密文
   - 成功：HTTP 200 且响应头 **`x-encrypted-param`** 就是下载参数；4xx 立即失败，5xx 最多重试 3 次；错误信息在 `x-error-message`。
5. `sendmessage` 里组装 item（**`aes_key` 是 base64(hex 字符串)，不是 base64(16 字节原始 key)**，这是最容易错的点）：

   ```js
   // 图片
   { type: 2, image_item: { media: { encrypt_query_param, aes_key: Buffer.from(aeskeyHex).toString('base64'), encrypt_type: 1 }, mid_size: filesize } }
   // 视频
   { type: 5, video_item: { media: {…同…}, video_size: filesize } }
   // 文件
   { type: 4, file_item: { media: {…同…}, file_name: <basename>, len: String(rawsize) } }
   ```

**入站（微信 → 本地）**

1. item 里有 `media.encrypt_query_param`（下载参数）与 `aes_key`（base64 的 hex 字符串）。
2. 下载：`${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(param)}`。
3. 解密：`aes_key = base64decode(item.aes_key)` → 得到 hex 字符串 → `Buffer.from(hex,'hex')` 才是真正的 16 字节 key；`AES-128-ECB` 解密后去 PKCS7 补齐。
4. 文件名：`file_item.file_name` 只取 basename；未知类型按魔数猜扩展名（png/jpg/gif/webp/mp4/pdf/zip）。
- 入站媒体体积上限：官方插件默认单文件 25MB、账号缓存 256MB；出站待实测。
- 语音：入站 silk 可用官方插件自带转码转 wav。出站 wav→silk **编码**已离线验证（`silk-wasm@3.7.1`
  可把 24 kHz mono WAV 编成 `#!SILK_V3`，解码回来的 PCM 长度一致），但 **iLink 是否接受并播放
  未真机验证**；v1 仍标实验，失败降级为「文本 + 文件」。见 §7 T9。

## 5. 状态与辅助

```
POST /ilink/bot/getconfig   { ilink_user_id, context_token }        → typing_ticket
POST /ilink/bot/sendtyping  { ilink_user_id, typing_ticket, status } // 1 开始，2 取消
POST /ilink/bot/msg/notifystart                                     // 客户端上线（可选）
POST /ilink/bot/msg/notifystop                                      // 客户端下线（可选）
POST /ilink/bot/getuploadurl { filekey, media_type, to_user_id,
      rawsize, rawfilemd5, filesize, thumb_rawsize, thumb_rawfilemd5,
      thumb_filesize, no_need_thumb, aeskey }                        // media_type: 1 图片/2 视频/3 文件/4 语音
```

- typing 需要先 `getconfig` 拿 ticket，且 ticket 与用户绑定；建议 4s 内没出字先发占位气泡，比 typing 更可靠。
- typing 调用要单独设短超时（≤3s），不能拖慢回复。

## 6. 错误码与恢复

| 码 | 含义 | 处理 |
|---|---|---|
| `-14` | token 失效（STALE_TOKEN） | 暂停该账号轮询，状态「需重新扫码」，告警；**不要**空转重试 |
| `-2` | 鉴权失败 / prepare failed | 检查 token/baseurl；主动推送时常见于窗口过期 |
| `ret != 0` | 通用失败 | 记录 ret/errcode/errmsg，按可恢复性重试 |
| HTTP 5xx / 网络 | 传输 | 指数退避 2s→60s，最多 10 次后置 error 状态（dsh 插件不退出） |

## 7. 必须实测的项（扫码后逐条回写结论）

| # | 项 | 方法 | 通过标准 |
|---|---|---|---|
| T1 | 扫码登录与二维码刷新 | 设置页刷新 3 次 | 每次都能出码并成功绑定 |
| T2 | 长轮询稳定性 | 连续 30 分钟空闲 | 无断连、无重复消息 |
| T2b | 工具进度气泡 | 让 agent 跑 3 个工具 | 气泡按序出现、不刷屏、可折叠 |
| T3 | 流式多消息 | 一条长回答分 4 段 | 顺序正确、不丢、不被合并/限流 |
| T4 | 限流阈值 | 1 分钟内发 6/10/15 条 | 找出首次失败的条数，回写本表 |
| T5 | 主动推送窗口 | 用户发言 1h/6h/12h/24h 后各推 1 条 | 找出首次失败的时间点 |
| T6 | 图片出站 | 发 1 张 png/jpg | 微信收到可查看 |
| T7 | 文件出站 | 发 1 个 ≤5MB pdf | 微信收到可下载 |
| T8 | 视频出站 | 发 1 个 ≤10MB mp4 | 可播放或明确报错 |
| T9 | 语音出站 | wav→silk 两种编码 | 可播放；失败记录错误码并降级 |
| T10 | 入站图片/文件/语音 | 各发 1 条 | 模型能拿到路径/转写文本 |
| T11 | `-14` 恢复 | 换 token 环境变量模拟 | 状态变「需重扫」，重扫后恢复 |
| T12 | 重启恢复 | 重启 dsh | 游标/context_token 恢复，不重放 |

> **T9 语音出站结论（2026-12-01，离线实测，未真机）**：`silk-wasm@3.7.1` 的 `encode()` 可把
> 24 kHz / 单声道 / 16-bit WAV（500 ms，24,044 B）编成 2,159 B 的 SILK_V3（文件头
> `02 23 21 53 49 4c 4b 5f 56 33`），`decode()` 回 24,000 B PCM（时长 540 ms 为解码侧帧对齐）。
> 编码链路可行；但 iLink 是否接受 `voice_item`（`encode_type: 6`）并播放尚未真机验证，
> 因此 **v1 继续降级「文本 + 文件」**，不把 T9 标记为通过。复现：
>
> ```bash
> mkdir -p /tmp/silk-exp && cd /tmp/silk-exp && npm init -y && npm install silk-wasm@3.7.1
> SILK_WASM_PATH=/tmp/silk-exp/node_modules/silk-wasm/lib/index.mjs \
>   node dsh-weixin/packages/dsh-weixin/spike/wav-to-silk.spike.mjs
> ```

## 8. 已知坑（照抄前人结论，避免重踩）

1. `context_token` 不是会话级，是**消息级**；缓存最新值并按 peer 存盘。
2. 游标丢了会重放；游标更新要「先处理消息，再落盘游标」。
3. 文本按字符切，不要按字节切（中文会断）。
4. `Content-Length` 不要手动设（Node 24）。
5. 不要用「保活脚本/伪造消息」绕过 24h 窗口——条款禁止，且会被风控。
6. 媒体上传的 `encryptQueryParam` 与 `aesKey` 必须与加密时一致，否则对方收到乱码。
7. 同一账号并发发送会乱序；发送必须串行（每 peer 一把锁，全局限流）。

## 9. 协议层实现契约（`packages/dsh-weixin/src/protocol/`，issue #67）

> 纯 ESM `.mjs`、无构建步骤；仅依赖 `node:*` 与注入的 `fetch`。来源为
> `@tencent-weixin/openclaw-weixin@2.4.10`（Tencent，MIT，git tag `v2.4.10` →
> commit `c6643f6f0ac03574eb126f2d69569ea4267cc3c6`）；只移植协议相关文件，
> 原 `LICENSE` 与来源说明见 `src/protocol/LICENSE`、`src/protocol/NOTICE.md`。
> `src/inbound/` 与 `src/outbound/` 复用这里的 AES/CDN 与文本切分实现，不保留第二套。

| 文件 | 职责 |
|---|---|
| `constants.mjs` | wire 常量：`MessageType` / `MessageItemType` / `UploadMediaType` / `MessageState` / `TypingStatus` |
| `errors.mjs` | `IlinkError`、ret/HTTP/网络错误归一与 `code`/`retryable` 映射 |
| `headers.mjs` | `X-WECHAT-UIN`、`iLink-App-ClientVersion`、`base_info` 与固定请求头 |
| `http.mjs` | JSON POST/GET、超时/abort、uint64 id 无损解析、脱敏日志 |
| `api.mjs` | `createIlinkApi`：getupdates/sendmessage/getuploadurl/getconfig/sendtyping/notifystart/notifystop |
| `auth.mjs` | `createQrLogin`：取码、8 状态轮询、PIN、IDC 重定向、过期刷新 |
| `cdn.mjs` | AES-128-ECB、aesKey 解析、CDN 下载/上传（与入站共用） |
| `media.mjs` | 出站加密上传、item 组装、silk→wav 转码 |
| `text.mjs` | 2,000 码点文本切分（出站复用） |

**API 约定**

- `createIlinkApi({ fetch, logger, baseUrl, token, channelVersion, botAgent, appId })`；
  每个方法都接受 `account`（含 `id`/`baseUrl`/`token`/`channelVersion`/`botAgent`/`ilinkUserId`），
  账号字段优先于工厂默认值。
- `sendMessage({ account, body })` 原样发送调用方组好的 `msg`；仅当 `body.base_info` 缺失时补默认值，
  不覆盖 sender（#71）已经填好的 `base_info`。
- `getUpdates({ account, cursor, signal })`：服务端 hold 超时视为空响应
  `{ ret: 0, msgs: [], get_updates_buf: <原游标> }`，由 poller 直接重试；外部 abort 抛 `ABORTED`。
- `sendTyping({ account, toUserId, status })` 内部 `getconfig` 取 `typing_ticket`（按账号+peer 缓存），
  使用 ≤3s 超时；拿不到 ticket 时抛 `TYPING_UNAVAILABLE`，由出站调用方静默降级。
- 所有方法在 `ret`/`errcode` 非 0 时抛 `IlinkError`；`code` 映射：`-14`→`STALE_TOKEN`（不可重试）、
  `-2`→`AUTH_FAILED`、其它→`API_ERROR`；HTTP 5xx/429 与网络错误 `retryable=true`，
  4xx→`HTTP_CLIENT_ERROR`，响应非 JSON→`INVALID_RESPONSE`。
- `parseWeixinApiJson` 把 `message_id`/`msg_id`/`svr_id` 的 JSON number 包成字符串，
  避免 JS number 精度丢失（uint64）。

**扫码登录（`createQrLogin`）**

- `start()` → `{ qrcodeImgContent, expiresAt }`；`qrcode_img_content` 只在内存中转交调用方，
  **不落盘、不进日志**；日志只记录状态名。
- `wait({ requestVerifyCode?, onQrCode?, onStatus?, signal?, timeoutMs? })` 是主循环：
  默认 1s 间隔、35s 长轮询、本地有效期 5 分钟；`expired`/`verify_code_blocked` 自动刷新，
  最多刷新 3 次（初始码 + 3 次刷新）。`need_verifycode` 时若有 `requestVerifyCode` 回调则自动带上
  `verify_code` 继续；否则返回 `{ connected: false, reason: 'need_verifycode' }`，调用方
  `submitVerifyCode(code)` 后再次 `wait()`。
- 结果：
  - `confirmed` → `{ connected: true, credentials: { botToken, botId, baseUrl, userId } }`；
  - `binded_redirect` → `{ connected: true, alreadyConnected: true, keepExistingToken: true }`，
    **不报错**；响应若带凭据则一并返回，否则沿用本机已存 token；
  - `scaned_but_redirect` → 以 `redirect_host` 切换后继续轮询（`https://<redirect_host>`）；
  - 刷新次数用尽 / 超时 / abort / 未知状态 → `{ connected: false, reason: ... }`。
- 设置页「刷新二维码」= 重新调用 `start()`；`start()` 每次都会重新 `get_bot_qrcode`。
