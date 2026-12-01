# protocol 测试夹具

全部为假值，不含真实 token、二维码、账号 id；单测不联网，`fetch` 由测试注入。

| 文件 | 用途 |
|---|---|
| `qrcode.json` | `get_bot_qrcode` 响应：`qrcode` 是轮询 token，`qrcode_img_content` 是展示内容 |
| `qr-status.json` | 覆盖 002 §2 的 8 个状态：`wait` / `scaned` / `need_verifycode` / `verify_code_blocked` / `scaned_but_redirect` / `expired` / `binded_redirect` / `confirmed` |
| `getupdates.json` | `getupdates` 响应；`message_id` 故意用超出 JS 安全整数的 number，验证无损解析为字符串 |
| `sendmessage.json` | `sendmessage` 响应：`message_id` + 新 `context_token` |
| `getuploadurl.json` | `getuploadurl` 响应：`upload_full_url` |
| `getconfig.json` | `getconfig` 响应：`typing_ticket` |
| `errors.json` | `-14` / `-2` / 通用非 0 的 `ret`/`errcode` 映射 |

`qr-status.json` 的 `redirect_host`、`baseurl` 都使用 `example.invalid`，避免被误当成真实服务地址。
