# 鸿蒙 App 配对契约（配对码版，2026-12-12）

> 面向 **App 侧实现**。服务端行为已在本仓插件落地并实测（issue #120 / PR #121）。
> 相机扫码不再是必需路径；App 用**配对码字符串**完成"绑定到哪个槽位"，用**launch token**完成 `token→cookie`。

## 0. 两个输入，各管一件事

| 输入 | 来源 | 用途 |
|---|---|---|
| **配对码** `XXXX-XXXX` | 插件页「鸿蒙」卡片显示（`display.notes`）或 `harmony_status` 的 `pairCode` | 告诉服务端「绑定到哪个槽位」 |
| **launch token** | 插件页卡片同时显示的**整条配对链接**里的 `?token=` | 换取 dsh 会话 cookie（dsh 自带机制，非本项目发明） |

配对码**不含凭据**，单靠它换不到 cookie；链接**不含绑定槽位语义**（Fragment 里其实也有，见 §1.2）。
两者都可单独使用：只给链接时 App 走原流程（Fragment 里的 `slotId`）；只给码时 App 仍需要一次 token（见 §1.1）。

## 1. 拿到凭据

### 1.1 从链接里取（推荐，一次给全）

```text
https://<host>/?token=<launch-token>#dsh-harmony-v3=<base64url({"v":3,"slotId":"<uuid>","pluginPubKey":"<base64url>"})>
```

- `token`：dsh 启动凭据，**只用于一次** `GET /?token=` 交换（§2）。
- Fragment：base64url(JSON)，App 本地解析出 `slotId`；服务端不解析 Fragment。

### 1.2 只有配对码时

App 还需要一次 `token` 才能换 cookie。两种做法（App 侧任选）：

1. 要求用户在 App 里粘贴**整条链接**（含 token）；
2. 让用户把卡片上的配对码 + 链接里的 token 分别输入。

> 服务端**不会**接受"只有配对码"就签发 cookie 的请求：那等于把 dsh 的认证降级成 8 位码。

## 2. token → cookie（实测，2026-12-12）

```http
GET https://<host>/?token=<launch-token> HTTP/1.1
Host: <host>
```

- 成功：**303**，`Location: ./`，`Set-Cookie: dsh-auth-<base64url(sha256(authority))>=<value>; …`
- 属性实测：`HttpOnly`、`SameSite=Strict`、`Path=/`、`Max-Age=2592000`（30 天）、**host-only**（无 `Domain`）、
  **无 `Secure`**（dsh 本体听 http，TLS 在反代终结——不要用 `Secure` 判断链路安全）。
- App 必须：禁止自动跟随 303（自己读 `Set-Cookie`），把 cookie 持久化到 HUKS，后续所有 `/api` 与 WSS 都带同一个 `Cookie`。
- 无效 token：**401**；此时按"重新出码"处理，不要重试旧链接。

## 3. 调 `/api`（实测）

```http
POST https://<host>/api/session/list HTTP/1.1
Host: <host>
Origin: https://<host>
Cookie: dsh-auth-…=<value>
Content-Type: application/json

{"type":"client-request","rpcId":"<任意唯一串>","method":"session/list","payload":{"args":{"_request":{}}}}
```

- 必须的请求头：`Host` 与 `--trusted-host` 一致；`Origin` 同 authority（或不发）。不匹配：**403**。
- 无 cookie：**401**。
- payload 形状注意：远程 RPC 是 **`{"args":{…}}`**；args 里还要再套一层**方法参数名**，而这个名字
  **按方法不同**（见 §3.0）。发 `{"payload":{}}` 会得到 `gateway/arguments-invalid`。
- 成功：**200**，body 是 `{"type":"server-response","rpcId":"…","result":{"ok":true,"value":…}}`。

### 3.0 RPC 方法参数名（按方法区分，2026-12-12 实测）

`args` 里的外层字段名取自 typert 描述符的参数名，**不是统一的 `_request`**：

| method | args 外层字段 |
|---|---|
| `session/list` | `_request` |
| `session/create` | `request` |
| `session/prompt` | `request` |
| `session/cancel` / `control` / `follow` / `fork` / `state` / `events` / `page` / `search` / `projections` / `rename` / `selectModel` / `attachment` / `wait` / `updateQueue` / `observe*` | `request` |

依据：`deepseek-harness` 当前 commit `5bd110c7c8` 的 `packages/api/session-controller/lib/typert.host.js`
（20 个 session 方法里 19 个用 `request`，只有 `list` 用 `_request`）。

```jsonc
// session/create → 200
{"type":"client-request","rpcId":"…","method":"session/create","payload":{"args":{"request":{…}}}}

// session/prompt → 200
{"type":"client-request","rpcId":"…","method":"session/prompt","payload":{"args":{"request":{"sessionId":"…","text":"…"}}}}

// session/list → 200（注意是 _request）
{"type":"client-request","rpcId":"…","method":"session/list","payload":{"args":{"_request":{}}}}
```

> 写错名字的表现是 `gateway/arguments-invalid`（`missing "_request"` 或 `unexpected "request"`），
> 按这张表核对即可，不需要猜。

### 3.1 绑定确认（核心新增）

1. `session/create`（同 §3 的调用形态，method 名以当前 dsh 为准）拿到 `sessionId`；
2. 通过 `session/prompt` 发送控制消息（**不是普通聊天**，插件在 `agent/pre-step` 拦截、不产出回复、不进聊天记录）：

```text
DSH_HARMONY_BIND_V1
{"code":"XE3Z-Y6PK","devicePubKey":"<EC P-256 SPKI, base64url>","nonce":"<随机 base64url ≥16>","name":"nova 14 活力版"}
```

也可以用 `slotId`（从 Fragment 读到的）替代 `code`：

```text
DSH_HARMONY_BIND_V1
{"slotId":"<uuid>","devicePubKey":"…","nonce":"…","name":"…"}
```

- `code` 与 `slotId` **二选一**，都给时以 `code` 为准。
- `devicePubKey`：HUKS 里生成的 EC P-256，SPKI DER 的 base64url（约 122 字符）。
- `nonce`：每次绑定生成一次，重放会被拒。
- 成功：服务端写 `binding.json`，槽位转 `bound`；`sessionId` 一并记录。

### 3.2 绑定错误码

| 返回 | 含义 | App 该做什么 |
|---|---|---|
| `CODE_MISMATCH` | 配对码不对（或已换码） | 让用户重新取码，不要重试同一个码 |
| `SLOT_MISMATCH` | `slotId` 与当前槽位不符 | 重新取链接/码 |
| `NONCE_REPLAYED` | 同一 nonce 重复提交 | 换新 nonce 重新绑定 |
| `INVALID_DEVICE_KEY` | `devicePubKey` 不是合法 EC 公钥 | 重新生成密钥对 |
| `NO_ACTIVE_SLOT` | 服务端没有活跃槽位 | 让用户在插件页点「扫码绑定」重新出码 |

## 4. WSS 实时流（实测）

```text
wss://<host>/api/remote.mux        ← 不带 token query，认证只靠 Cookie
```

- 握手成功：**101**；3 秒内至少 1 个 server Ping（默认 2s 一次）。
- 只接受**文本帧**；二进制帧 → close **1003** `text messages required`。
- 打开逻辑流（文本帧）：

```json
{"type":"open","streamId":"<唯一>","endpoint":"$events","payload":{"args":{}}}
```

- downlink 帧形如 `{"type":"item","streamId":"…","value":{"type":"ready","clientId":"…","host":{"home":"…"}}}`。
- **不要再依赖 409**：当前 dsh commit 里"同一 cookie 第二个 mux 返回 409"的分支已不存在，实测第二个 socket 直接 101。
  App 需自己保证同一时刻只保留一个 mux。

## 5. 超时与重试（按实测隧道抖动给的建议）

- `/api` 单跳 RTT 实测 1.3s–13.2s；WSS 握手 1.1s–8.4s，偶发一次 `socket hang up`。
- 建议：HTTP 超时 ≥15s；WSS 首连重试 ≥2 次（间隔 ~1.5s）；不要把首次失败当致命错误。

## 6. 绑定期望（服务端视角）

绑定成功后服务端应能观察到：

- `$DSH_HOME/harmony/pair-state.json`：`status: bound`，`pairCode` 消失（码只在 `waiting` 期间存在）；
- `$DSH_HOME/harmony/binding.json`：`slotId` / `deviceKey`（sha256） / `devicePubKey` / `sessionId`，权限 `0600`；
- `harmony_status` / `harmony_devices` 两个工具能读出该设备的前缀信息。

## 7. 安全红线

- 不得在日志/埋点输出：cookie、`Authorization`、`Set-Cookie` 原文、完整配对链接（含 token）。
- 可以输出：`slotIdPrefix`、`deviceKeyPrefix`、`sessionId`、HTTP 状态码、WS close code。
- 配对码可以显示给用户，但不要写进上报数据。
