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
GET  /ilink/bot/get_bot_qrcode?bot_type=3          → { qrcode, qrcode_img_content }
GET  /ilink/bot/get_qrcode_status?qrcode=<qrcode>  （长轮询 ~35s，可重复）
     → { status: "wait"|"confirmed"|"binded_redirect", bot_token, ilink_bot_id, baseurl, ilink_user_id }
```

- 扫码确认后持久化 `bot_token` + `ilink_bot_id` + `baseurl`；`binded_redirect` 表示该微信已绑定过此 bot，token 仍可用（不算失败）。
- 二维码有效期有限，过期需重新获取；设置页「刷新二维码」即重新走一次。
- 每个请求固定头：

```
Content-Type: application/json
AuthorizationType: ilink_bot_token
Authorization: Bearer <bot_token>
X-WECHAT-UIN: base64(big-endian uint32 随机)
iLink-App-Id: bot
iLink-App-ClientVersion: <整数>
```

- `X-WECHAT-UIN` 每次请求都要重算；不要设 `Content-Length`（Node 24/undici 会拒绝，官方插件 2.4.2 的修复）。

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

- 媒体加密：**AES-128-ECB**，`aesKey` 在 item 里（base64）；CDN 下载后解密；上传前加密，长度按 16 字节补齐。
- 出站媒体：`POST /ilink/bot/getuploadurl`（`media_type`：1 图片 / 2 视频 / 3 文件）→ 预签名 URL → PUT 加密内容 → `sendmessage` 带 `aes_key` + CDN 引用。
- 入站媒体体积上限：官方插件默认单文件 25MB、账号缓存 256MB；出站待实测。
- 语音：入站 silk 可用官方插件自带转码转 wav；**出站 wav→silk 编码未验证**，v1 标实验，失败降级为「文本 + 文件」。

## 5. 状态与辅助

```
POST /ilink/bot/getconfig  { ilink_user_id, context_token }        → typing_ticket
POST /ilink/bot/sendtyping { ilink_user_id, typing_ticket, status } // 1 开始，2 结束
POST /ilink/bot/notifystart / notifystop                             // 官方插件的上下线通知（可选）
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

## 8. 已知坑（照抄前人结论，避免重踩）

1. `context_token` 不是会话级，是**消息级**；缓存最新值并按 peer 存盘。
2. 游标丢了会重放；游标更新要「先处理消息，再落盘游标」。
3. 文本按字符切，不要按字节切（中文会断）。
4. `Content-Length` 不要手动设（Node 24）。
5. 不要用「保活脚本/伪造消息」绕过 24h 窗口——条款禁止，且会被风控。
6. 媒体上传的 `encryptQueryParam` 与 `aesKey` 必须与加密时一致，否则对方收到乱码。
7. 同一账号并发发送会乱序；发送必须串行（每 peer 一把锁，全局限流）。
