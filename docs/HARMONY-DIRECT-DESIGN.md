# HarmonyOS 直连 dsh 壳方案（第四轮修订稿）

> 状态：**P1/P3/P4 已实现，P0/P2 待真机与远程实例联调**（2026-12-12）。
> 已落盘：`dsh-harmony-plugin`（单槽位配对/绑定确认/状态工具/CLI/安装器，离线单测 53 项通过）与
> `dsh-harmony-app`（配对/会话/聊天/设置，`hvigorw assembleHap` 通过，产物为未签名 HAP）；
> `dsh-launcher/ecosystem.json` 已登记插件（sha256 + commit）；根 CI 增加 `harmony-hap` job（默认跳过）。
> 未实现/待验收：真机 §3.4.5 各项、`agent/pre-step` 在真实 profile 的挂载、`session/follow` 帧形状（issue #104/#106）。
> 未改 `deepseek-harness`、未改三组件版本、未打 tag。

> **2026-12-12 审查决议（已并入本文）**
>
> 1. 配对是**持久单槽位绑定**：扫码后一直通过，直到下一次 App 扫码覆盖；本项目不定义临时登录、过期、刷新、撤销状态。
> 2. 扫码时二维码里的 dsh 原生启动凭据只用于换取 dsh 签发的持久会话 cookie；这是 dsh 自带引导机制，不是本项目新增的临时登录态。
> 3. 真机截图确认：`nova 14 活力版`，系统 `7.0.0(26.0.0)`，已在 DevEco 设备列表中选中；仓库/issue 只写型号与系统版本，不写完整 UDID。
> 4. 有域名的广域网入口已存在；DNS、TLS、反向代理、`trusted-host` 等属于 dsh 部署侧，不作为需要用户回答的问题。
> 5. 子模块已自行调研，结论见 §3.4；不再询问 `/connect?token=` 等端点选择。
> 6. 不做 HarmonyOS 专用提示词 / preset；HAP 与插件都要发布；远程 dsh agent 现在的配合方式见 §10，用户需要做什么见 §10.7。

## 0. 一句话结论

新增两个伞仓普通目录：

- `dsh-harmony-app/`：鸿蒙系统（HarmonyOS / ArkTS）原生壳，负责扫码、保存 dsh 会话 cookie、展示会话、直连远程 dsh 的 `HTTPS + WSS`。
- `dsh-harmony-plugin/`：远程 dsh 进程内的轻量插件，负责「插件 → 鸿蒙」配对入口、单槽位绑定状态与状态工具；**不转发消息体**。

链路：**App →（已有域名广域网 + TLS 反代）→ dsh 自带 gateway 的 `/api` 与 `/api/remote.mux` → dsh 本体**。
不经过微信 iLink、不经过任何微信 MCP/中转服务、不新增自建消息网关。

```text
┌──────────────────────────┐        HTTPS / WSS（已有域名广域网）
│ dsh-harmony-app（鸿蒙壳） │ ─────────────────────────────────────────────┐
│ 扫码 / 会话 cookie / UI   │                                             │
│ DshClient / Rpc / Mux     │ ◄──── cookie / RPC / stream ─────────────────┤
└──────────────────────────┘                                             │
                                                                        ▼
                                                      ┌──────────────────────────────┐
                                                      │ 远程 dsh web/gateway（不改）  │
                                                      │  /?token=… → Set-Cookie       │
                                                      │  /api/{ns}/{method}           │
                                                      │  /api/remote.mux              │
                                                      └──────────────┬───────────────┘
                                                                     │ 进程内 seam
                                                                     ▼
                                                      ┌──────────────────────────────┐
                                                      │ dsh-harmony-plugin           │
                                                      │ connector / tools / 单槽绑定 │
                                                      └──────────────────────────────┘
```

## 1. 目标与非目标

### 1.1 目标

1. 让鸿蒙手机作为一个**一等远程客户端**操作远程 dsh：会话列表、发消息、看流式输出、审批/中断可见。
2. 建链体验参考 `dsh-weixin` 的扫码连接：**插件页生成二维码 → 手机扫码 → 持久绑定 → 后续自动连接**。
3. 传输层直连远程 dsh 的已有域名入口，协议使用 dsh 自带 RPC/WS，而非微信 iLink 协议。
4. 不改 `deepseek-harness`；新增组件均为伞仓普通目录，符合 `.AGENT.md` 的 monorepo 铁律。

### 1.2 非目标

- 不做微信/企微/iLink 通道，也不调用任何微信 MCP 中转。
- 不在伞仓发布 dsh 本体或桌面版。
- 不引入业务侧的过期、刷新、撤销、专用提示词/preset。
- 不负责 DNS/TLS/反代/`trusted-host` 的部署配置；这些是 dsh 部署侧既有能力。
- 本轮不实现 ArkTS 业务代码，不改 CI/清单。

## 2. 仓库规则与约束

| 约束 | 本方案的处理 |
|---|---|
| 伞仓唯一权威代码/发布仓，组件为普通目录 | 两个新目录直接在伞仓根下建立，内部禁止 `.git` / `.gitmodules` |
| `deepseek-harness` 是唯一子模块、只读消费 | 只调研、不改；App 与插件只使用对外协议/插件 seam |
| 组件目录内 `.github/workflows/*` 是死文件 | 新目录不建 workflow；发布仍走伞仓根 `.github/workflows/release.yml` |
| D2 凭证红线：`.credentials.yaml` / `launch-token.json` / `connections.json` / `sessions/` 永不入仓或清单 | 新目录 `.gitignore` 显式排除；方案与代码只写路径，不写真实值 |
| `docs/` 是路线图/设计/审查/日志单一事实源 | 本方案落在 `docs/HARMONY-DIRECT-DESIGN.md`，工作日志追加 `docs/WORKLOG.md` |
| 全量 tag 发布、三方版本一致 | HAP 与插件都纳入伞仓 Release；按 `docs/RELEASING.md` 做版本 bump 与清单钉 commit |

## 3. 事实基线与选型依据

### 3.1 微信扫码逻辑中可复用的是「交互骨架」，不是协议

`dsh-weixin` 的扫码链路是：

```text
dsh web 插件页 → cliAccounts.connect → weixin-cli auth login --json
→ 输出 QR_URL → control.offer(url) → 手机扫码确认 → 写本地 accounts.json
→ 长轮询/getupdates → session bridge → sendmessage
```

直接证据：

- `dsh-weixin/docs/008-connection-ux.md`：第三方插件不能新增 Remote namespace，连接入口必须走 `ctx.cliAccounts.register()` + CLI + `control.offer(url)`。
- `dsh-weixin/packages/dsh-weixin/src/cli.mjs`：插件页 `connect` 跑 CLI 并抓取 `QR_URL`。
- `dsh-weixin/packages/dsh-weixin/src/accounts.mjs`：`$DSH_HOME/weixin/accounts.json`（0600）原子写。
- `dsh-weixin/packages/dsh-weixin/src/bridge/index.mjs`：`peerUserId → sessionId` 持久化映射。
- `dsh-weixin/packages/dsh-weixin/src/poller.mjs`：2s→60s 退避、`needs-login` 状态机。

照搬的是：connector account、本地安全存储、会话映射、重连退避、工具面状态查询。
不照搬：二维码 TTL/刷新、8 分钟 CLI 等待、token 落盘规则；本方案是持久单槽位绑定。

### 3.2 必须替换的部分

iLink 的 `get_bot_qrcode` / `get_qrcode_status` / `getupdates` / `sendmessage`、CDN AES 媒体、`context_token`、24h 主动推送窗口、`-14/-2` 错误码均属于微信通道语义，不进入本方案。

### 3.3 为什么 App 直连 dsh 自带 API，而不是插件自建网关

第三方插件没有稳定的 `ctx.router` / `ctx.http` / `ctx.ws` 公开挂载点；`ctx.remote.$mount` 只装客户端代理，不在 Host 注册新端点。内部 `ctx.webServer.register()` 可挂路由，但不提供 Connection 认证，会让 App 绕过 Peer/access 体系，兼容性风险高（`deepseek-harness/packages/host/webserver/README.zh.md`）。

因此：

- 配对入口：插件页 `connector account` + CLI 出二维码。
- 认证与消息：App 直接走 dsh 已有 `/api` 与 `/api/remote.mux`。
- 插件：只维护单槽位绑定状态与工具面，不做认证网关、不转发消息。

### 3.4 子模块调研结论（已自行研究，不再回头提问）

调研对象：`g:/project/dsh-ecosystem/deepseek-harness` 当前工作树，只读。

#### 3.4.1 dsh 已有 WAN 能力，部署侧负责

官方形态是「具体 IP 监听 + 反向代理持有域名与 TLS + `--public-url` 仅作广告 + `--trusted-host` 放行 authority」：

- `--host` 只接受具体本机 IP；`0.0.0.0` / `::` / wildcard 被拒绝。证据：`deepseek-harness/docs/cli-help.md:175-202`、选项描述 `packages/bundle/web-app/src/startup.ts:64-67`、实际校验 `startup.ts:95-96`、`docs/subsystems/web-server.md:37-43,80`。
- `--public-url` 只影响打印 URL / `DSH_WEB_URL` / runtime context，**不授予信任**。证据：`docs/user/guide/public-deployments.md:11-13,25`。
- 反代必须原样保留 `Host`、剥 mount 前缀、转发 `Upgrade`/`Connection`、改写 cookie Path、HTTPS 侧加 `Secure`。证据：`docs/user/guide/public-deployments.md:15-27`。
- Host/Origin 信任围栏：Host 必须为 loopback、监听 IP 或 `trustedHosts`；有 `Origin` 时必须与 Host 同 authority，`null`/cross-site 拒绝。证据：`packages/client/connection/src/api-request-trust.ts:121-176`。

**责任分界**：DNS、域名、TLS、反代、监听 IP、`trusted-host`、launch token 分发都属于 dsh 部署侧；用户已明确「有域名的广域网」，本方案不再把这些列为待答问题。

#### 3.4.2 认证交换：使用根路径换取持久 cookie，不使用 `/connect`

当前子模块两种端点都存在：

- `GET /?token=<launch-token>`（证据：`packages/client/connection/src/browser-auth.ts:263-305`）：
  - 成功返回 `303`、`Set-Cookie`，不服务 index。
  - 签发 **v1 cookie**：`dsh-auth-<sha256(authority)>`，默认 30 天，host-only、`Path=/`、`HttpOnly`、`SameSite=Strict`，HTTPS 时 `Secure`。证据：`browser-auth.ts:116-149,130-140`、默认有效期 `packages/client/connection/src/index.ts:106-115`。
  - 签名 secret 持久化在 `$DSH_HOME/.credentials.yaml`，所以 v1 cookie 可跨 dsh 重启复用（同 authority、未过期）。证据：`packages/client/connection/README.md:43`、`.agents/notes/implemented/architecture/2026-08-24-browser-token-authentication.md:19-21,39`。
- `GET /connect?token=<launch-token>&interactions=...`（证据：`browser-auth.ts:314-348`、`connect-protocol.ts:6-7`）：
  - 成功返回 `302`、`Set-Cookie`，签发 v2 cookie，并创建 owner Peer。
  - v2 cookie 对应 Peer，socket 关闭后 Peer 移除，之后需重新 `/connect`。证据：`.agents/notes/implemented/architecture/2026-10-09-operator-scoped-connect-handshake.md:11-21,31`。

**本方案选择根路径 v1 cookie**：它跨重启持久，符合「扫码后一直有效，直到下一次扫码覆盖」；不选择 `/connect`，避免把 App 会话绑定到短命 Peer。
二维码 query 中的 dsh 启动凭据只用于这一次 token→cookie 交换；本项目不把它包装成登录态、不设有效期、不自动刷新。

#### 3.4.3 WSS 握手：只认请求头，不支持 query token

- `/api/remote.mux` 升级调用 `connection.admitConnection(req)`（`packages/api/gateway/src/index.ts:264-301`）。
- `admitConnection` → `admit(request)` → `isTrusted` → cookie 认证；`ConnectionTrustRequest` **只有 headers**，没有 URL/query（`packages/client/connection/src/rpc-host.ts:122-167`、`packages/client/connection/src/rpc.ts:97-101`）。
- HTTP carrier 只在根交换和 `/connect` 接受 query token，不接受 `Authorization` header token（`packages/client/connection/README.md:41`）。
- 拒绝码：401/403/409；409 是同一 API cookie 重复占用 socket（`packages/api/gateway/src/stream-server.ts:452-468`、`rpc-host.ts:145-151`）。
- 升级后：server 默认 2s Ping（默认值 `packages/api/gateway/src/index.ts:147`）、2 次无活动断开（`stream-server.ts:42,107-127`）；只接受文本帧，二进制帧 close 1003（`stream-server.ts:162-172`）；close 1001/1011 对应 Peer 离开/失败帧投递（`stream-server.ts:434-444,279-287`），1008 对应非法流请求（`stream-server.ts:171`）。

**App 侧必须**：手动处理 303/302 + `Set-Cookie`，持久化并按 authority 回送 cookie；每个 `/api` 请求和 WSS 握手都带同一 authority 的 `Cookie`；WSS URL 不能带 token query；Host/Origin 必须与外部域名一致。

#### 3.4.4 插件不能替代认证

- `ctx.connection` 与 `ctx.webServer` 都是 core 服务，不是 capability seam（`deepseek-harness/docs/capability-seams.md:621,705`）。
- `BrowserAuth` 未从 `packages/client/connection/src/index.ts:17-56` 导出，插件不能自定义 launch token 或签发 cookie。
- 插件若自建 HTTP/WS 路由，不在 Connection 自动认证范围内，必须自己调用 `admit`/`requestRejection`，与「插件不自建路由」的约束冲突。
- 现有业务插件只在已认证 `/api` 通道内注册端点或消费既有认证。

结论：配对与认证必须在 App 侧用 dsh 原生机制完成；插件只做业务状态。

#### 3.4.5 真机信息

截图（DevEco 设备选择器）显示：

- 真机：`nova 14 活力版`
- 系统：`7.0.0(26.0.0)`
- 设备标识只在 IDE 中保留；仓库与 issue 只写型号和系统版本，不写完整 UDID。

仓内对 HarmonyOS / ArkTS / ohos **0 命中**，因此没有仓内证据可推断 SDK 行为；下列项目列为真机验证，不作为方案问答题：

1. HTTP 客户端能否手动消费 303/302 与 `Set-Cookie`，并按 `Max-Age`/`Path`/host-only/`HttpOnly`/`Secure` 持久化回送。
2. 能否精确设置 `Host` 为外部域名、控制 `Origin`、避免 cross-site/`null`。
3. WSS 握手能否携带自定义 `Cookie` 头；能否自动响应 Ping；能否观察 close code。
4. 是否只发文本 JSON 帧（二进制帧会被 close 1003）。
5. HTTPS authority 含 `https:` scheme，与 HTTP 不互通；真机需验证 cookie 不串用。
6. mount 反代下外部路径与 cookie Path 是否一致。
7. **扫码 SDK 能否返回带 `#fragment` 的完整 URL**（`slotId` / `pluginPubKey` 都在 fragment 中）；此项是 P0 spike 的首要验证点，若拿不到 fragment，需改为扫码后由 App 向用户索取配对码或改用完整二维码图片解析。

**P1 实施结论（2026-12-12 修订）**：此前「SDK 不含 Scan Kit」的结论有误——本机 SDK 的 `hms`
侧包含 `@kit.ScanKit`（`@hms.core.scan.scanBarcode`），真机 `nova 14` 上默认界面扫码可用，且返回
`ScanResult.originalValue` 为**完整 URL（含 `#dsh-harmony-v3=` fragment）**，验证点 7 通过。
`pages/PairPage.ets` 的输入面按 §4.2.1 以**配对码/整条链接**为主；扫码作为次要入口（系统扫码界面，
相机已预授权，取消码 1000500002 已处理），扫描文本交给 `transport/pairing.ets` 的 `parsePairLink()`。

## 4. 配对与绑定设计

### 4.1 参与方

| 角色 | 所在位置 | 职责 |
|---|---|---|
| 配对发起 | 远程 dsh 进程内插件 CLI | 生成单槽位配对二维码，等待首次/下一次扫码 |
| 二维码载体 | dsh web 插件页「鸿蒙」账号卡片 | 只展示二维码/链接；与微信 connector account 同款 UX |
| 扫码方 | 鸿蒙 App | 解析二维码、走 dsh 原生 token→cookie 交换、保存 v1 cookie、提交设备公钥 |
| 确认方 | dsh-harmony-plugin | 校验 `slotId`，写入单槽位绑定，通知 CLI 与状态工具 |

### 4.2 二维码内容（v3）

二维码是 dsh 启动 URL 加配对 fragment：

```text
https://<dsh-public-host>/?token=<dsh-launch-token>
  #dsh-harmony-v3=<base64url({
    "v":3,
    "slotId":"<uuid>",
    "pluginPubKey":"<base64url>",
    "name":"<optional device name hint>"
  })>
```

规则：

- query 中的 `token` 是 dsh 原生启动凭据，只用于 `GET /?token=...` 换取 v1 cookie；它不是本项目定义的登录态，不设业务侧过期。
- **「二维码不过期」以 dsh 侧 launch token 未失效为前提**：dsh 重启或其他原因导致 token 失效后，同一二维码换 cookie 会 401；此时按 `failed` 处理，提示插件重新出码，而不是继续重试旧二维码。
- fragment 中的 `slotId` / `pluginPubKey` 由 App 读取，服务器不解析；用于确认二维码来自目标插件与目标部署。
- 扫码成功后 App 持久使用 v1 cookie；下一次扫码覆盖 `binding.json` 中的设备，旧设备下一次请求即失效。
- 二维码不写设备账号、模型 key、真实密钥或业务数据；完整 QR URL 不进 issue/日志。
- 同一二维码重复扫码且绑定未变时，App 直接进入已连接态；已被另一台设备覆盖时提示重新扫码。

### 4.2.1 配对码（无摄像头路径）

dsh 的连接器卡片**不渲染二维码**：`@deepseek-ai/dsh-client-ui-connector-account` 对任何连接器都只把
`operation.authorizationUrl` 用 `window.open` 打开（微信能"出码"是因为它的 URL 本身就是微信托管的二维码图片）。
本仓插件不能给 dsh 注册 web 路由（§3.4.4），也没有地方托管二维码图片，因此增加**可读配对码**作为等价入口：

- **形状**：`XXXX-XXXX`，字母表 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`（去掉 `0/O/1/I` 等易混字符），大小写不敏感。
- **生成**：每次 `harmony-cli pair` 生成新槽位时一并生成，随 `pair-state.json`（0600）保存；`status` 变为 `bound` 后不再出现在任何视图里。
- **展示**：插件页「鸿蒙」卡片在 `connecting` 阶段用 `display.notes` 显示「配对码：`XXXX-XXXX`」和完整配对链接；`harmony_status` 工具同样返回 `pairCode`。
- **校验**：App 的绑定控制消息可以用配对码代替 `slotId`：

  ```text
  DSH_HARMONY_BIND_V1
  {"code":"K7QM-3ZPA","devicePubKey":"<base64url>","nonce":"<base64url>","name":"可选设备名"}
  ```

  插件用 `timingSafeEqual` 比对当前槽位的码；不匹配返回 `CODE_MISMATCH`，槽位状态不变。
- **与二维码的关系**：两者指向同一个槽位，任选其一即可；配对码不含 launch token，不能单独换取 cookie——
  App 仍按 §5.2 用自己的凭据完成 `token→cookie`，配对码只回答"绑定到哪个槽位"。
- **不做**：不设过期、不做刷新、不做撤销；下一次 `pair` 生成新码即覆盖旧码（与槽位语义一致）。

### 4.3 状态机

| 状态 | 含义 | 处理 |
|---|---|---|
| `waiting` | 二维码已生成，等待扫码 | 无倒计时；CLI/卡片保持等待 |
| `binding` | App 已扫码，正在换取 cookie 与绑定槽位 | App 显示「正在绑定」 |
| `bound` | 单槽位绑定写入 `$DSH_HOME/harmony/binding.json` | CLI 输出成功；卡片显示已连接 |
| `replaced` | 新设备扫码覆盖了旧绑定 | 旧 App 下一次请求收到绑定失效，提示重新扫码 |
| `failed` | 网络失败、校验失败或 dsh launch token 失效 | 网络/校验失败可重试当前二维码；token 失效（401）必须提示插件重新出码 |

#### 4.3.1 绑定确认协议

绑定确认是控制消息，不是普通聊天：

1. App 完成 `GET /?token=...` 换取 v1 cookie，并成功读取 fragment 后，用 `session/create` 建立会话。
2. App 通过 `session/prompt` 发送一条以固定标记开头的控制消息：

```text
DSH_HARMONY_BIND_V1
{"slotId":"...","devicePubKey":"...","nonce":"...","name":"可选设备名"}
```

3. 插件监听 `session/event` / `agent/request`，只把以 `DSH_HARMONY_BIND_V1` 开头的请求识别为绑定确认；其他消息一律按普通聊天处理。
4. 插件校验：`slotId` 等于当前 `harmony-cli pair` 生成的槽位、`nonce` 未被使用、`devicePubKey` 是合法 base64url 公钥。cookie 本身的合法性由 dsh Connection 在 `/api` 入站时完成，插件不重复鉴权。
5. 校验通过：原子写 `$DSH_HOME/harmony/binding.json`，更新 `$DSH_HOME/harmony/pair-state.json` 为 `bound`，CLI/插件页读到状态后从 `waiting/binding` 迁到 `bound`。
6. 校验失败：写 `pair-state.json` 为 `failed` 并记录脱敏原因，App 显示失败；token 失效导致的 401 必须重新出码，不走绑定确认。
7. 幂等：同一 `slotId + devicePubKey + nonce` 重复提交返回 `bound`，不重复建会话；同一 `slotId` 但不同 `devicePubKey` 成功确认后视为换绑，旧设备进入 `replaced`。

该控制消息不进入普通聊天记录展示；插件也不为它生成 assistant 回复。

#### 4.3.2 密钥与身份模型

| 概念 | 生成方 | 用途 |
|---|---|---|
| `slotId` | 插件每次 `harmony-cli pair` 生成 UUID | 标识当前活跃配对槽位；下一次出码换槽位 |
| `pluginPubKey` | 插件随二维码生成 | App 校验二维码确实来自目标插件/目标部署；MVP 只作来源标识，不参与加密 |
| `deviceId` | App 首次启动生成 UUID 并持久化 | 标识一个 App 安装实例；卸载重装视为新设备 |
| `devicePubKey` | App 在 HUKS 中生成 EC P-256 密钥对，公开部分随绑定消息提交 | MVP 作为设备身份标识；预留后续消息签名，当前不做端到端加密 |
| `deviceKey` | `sha256(slotId + deviceId)` | 本地状态索引、去重与换绑判断，不是认证凭据 |
| v1 cookie | dsh 签发 | 日常 `/api` 与 WSS 鉴权；只存 App HUKS，插件侧不保存 |

`binding.json` 只保存 `slotId`、`deviceKey`、`devicePubKey`、`sessionId`、`status`、`updatedAt`，不保存 cookie、QR 原文或完整 launch token。

### 4.4 设备与会话映射

沿用 `dsh-weixin` 的 bridge 思路，但只保留一个活跃绑定槽位：

```text
slotId = 二维码中的绑定槽位
deviceKey = sha256(slotId + deviceId)
sessionId = 持久化在 $DSH_HOME/harmony/state.json
```

- 首次绑定：App 用 `session/create` 建会话并发送一条绑定确认消息（由插件识别，不进入普通聊天展示）。
- 下次扫码：直接覆盖 `binding.json` 的 `deviceId` / `devicePubKey` / `sessionId`；旧设备下一次请求即失效。
- 重启恢复：App 读本地 `slotId/deviceId/sessionId`，先 `session/list` 校验，存在则 `session/follow` 续接。
- 空闲回收：30 分钟无活动可释放 stream，但保留 sessionId 映射。
- 不做独立 revoke；换绑就是唯一失效方式。

### 4.5 安全边界

- 二维码中的启动凭据只用于换取 dsh v1 cookie；App 侧只持久保存 dsh 签发的会话 cookie，日志只记录 `slotIdPrefix`。
- App 侧 cookie 与 `extraHeaders` 存 `@ohos.security.huks`，业务配置存 `@ohos.data.preferences`；任何日志/埋点不得输出 cookie 或完整 QR。
- 插件侧 `binding.json` / `state.json` 写 `$DSH_HOME/harmony/`，目录 0700、文件 0600；只存 hash、设备公钥、sessionId、状态，不存凭据原文。
- 公网必须为 `https://` + `wss://`；禁止明文跨公网。
- Host/Origin 信任围栏由 dsh 部署侧配置；App 侧必须让外部 Host/Origin 与 `--trusted-host` 一致。
- 若部署在 Cloudflare Access 之后，`extraHeaders` 由 App 保存并随 `/api` 与 WSS 握手一起发送。

## 5. 广域网通信设计

### 5.1 部署形态

```text
鸿蒙 App ──TLS──> https://<已有域名> ──反代──> 远程 dsh web/gateway
                         │                         │
                         └─ WSS /api/remote.mux ───┘
```

- 域名/TLS/反代已由部署侧提供；本方案只要求存在一个可用的 `https://<domain>` 入口。
- dsh 部署侧按 `docs/user/guide/public-deployments.md` 配置具体 `--host`、`--public-url`、`--trusted-host`，反代保留 Host/Upgrade 并改写 cookie Path。
- 本组件不改部署脚本、不问用户域名细节；部署问题属于 dsh 侧。

### 5.2 App 传输层契约

| 能力 | dsh 侧事实 | 鸿蒙实现要点 |
|---|---|---|
| token→cookie | `GET /?token=` → 303 + `Set-Cookie`（v1 cookie） | HTTP 客户端禁止/手动处理跳转，读取并持久化 `dsh-auth-*` |
| cookie 回送 | 名称按 authority hash；host-only、`Path=/`、`Secure`（HTTPS） | 每个 `/api` 与 WSS 握手显式带 `Cookie`；WSS URL 不带 token |
| unary RPC | `POST /api/{namespace}/{method}` + envelope | 复用 `rpcId`；401/403/409 走配对/重连流程 |
| 实时流 | `wss://{authority}/api/remote.mux` | open/cancel/item/end/error 文本 JSON 帧；重连后重放 open |
| 心跳/断连 | server 2s Ping，2 次无活动断开；close 1001/1008/1011/1003 | App 自动 Pong、观察 close code、触发重连或重新配对 |
| Host/Origin | 必须与 `--trusted-host` 一致；cross-site/null 拒绝 | 精确设置 Host，Origin 同 authority 或不发送 |

### 5.3 会话消息路径

1. App `session/list` 获取会话；`session/create` 新建；`session/prompt` 发消息（首版纯文本）。
2. 同一 `rpcId` 关联 unary 响应；流式输出走 `$events` / `session/follow` 逻辑流。
3. 工具进度、审批请求等事件从 mux 投递到 App UI；App 用既有确认入口回传。
4. 断线：未确认发送的消息进 App 本地 outbox，重连后按 `clientId` 幂等重放；二进制帧禁用。

## 6. 组件设计

### 6.1 `dsh-harmony-app/`

HarmonyOS Stage 模型 ArkTS 应用，分层：

```text
dsh-ecosystem/                  # 根级 DevEco 工程元数据
├── oh-package.json5
├── build-profile.json5         # modules[0].srcPath = ./dsh-harmony-app
├── hvigorfile.ts
└── AppScope/

dsh-harmony-app/                # 业务模块
├── README.md / LICENSE / .gitignore
├── oh-package.json5 / hvigorfile.ts
└── src/main/
    ├── module.json5
    ├── ets/entryability/EntryAbility.ets
    ├── ets/pages/Index.ets
    ├── ets/transport/contracts.ets
    └── resources/base/{element,media,profile}/
```

实施阶段补齐：

- `pages/PairPage.ets`：二维码扫描、状态、错误提示（无刷新按钮）。
- `pages/SessionListPage.ets` / `pages/ChatPage.ets` / `pages/SettingsPage.ets`。
- `transport/{auth,rpc,mux,reconnect}.ets`：token→cookie、RPC、WS mux、退避重连。
- `storage/{binding,session,secure}.ets`：HUKS cookie 与偏好设置。

### 6.2 `dsh-harmony-plugin/`

Node/Cordis bundle，装进远程 dsh 的 web profile：

```text
dsh-harmony-plugin/
├── README.md
├── LICENSE
├── .gitignore
├── package.json              # @kuaizhongqiang/dsh-harmony，bin: harmony-cli
├── cordis.patch.yml          # 仅 Host row；不做 preset
├── index.mjs                 # name/version/inject/Config/apply
├── bin/harmony-cli.mjs       # status/pair
├── install.ps1               # 实施阶段新增：launcher pull 的入口，需纳入清单 sha256
├── install/install.mjs       # 实施阶段新增：幂等安装器（备份 + 改 profile + pnpm/npm install + 不重启）
├── src/config.mjs            # 配置面
├── src/pairing.mjs           # 单槽位配对状态机（实施阶段）
├── src/devices.mjs           # binding.json / state.json（0600 原子写，实施阶段）
├── src/tools.mjs             # harmony_status / harmony_devices（实施阶段）
└── test/*.test.mjs           # 离线单测
```

插件只使用公开 seam：

- `inject: ['tools', 'cliAccounts']`；不声明 `webServer` / `connection` / `remote`。
- `ctx.cliAccounts.register({ name:'harmony', ... })`：插件页连接卡片。
- `ctx.tools.register()`：状态查询与绑定槽位查询；不新增 Remote namespace。
- `session/event` / `agent/*` 事件：只做绑定确认与状态展示。
- `$DSH_HOME/harmony/*.json`：插件运行时状态，永不入仓。

## 7. 错误与重连

| 场景 | 处理 |
|---|---|
| 扫码被下一台设备覆盖 | 旧 App 下一次请求收到 `replaced`，提示重新扫码 |
| token→cookie 303/302 处理失败 | App 手动读 `Set-Cookie`；不依赖浏览器跳转 |
| 401 | cookie 无效或 token 无效；回到扫码配对 |
| 403 | Host/Origin 不在 `trustedHosts` 或被反代改写；由 dsh 部署侧检查 |
| 409 | 同一 cookie 重复占用 WSS socket；关闭旧 socket 后重连 |
| WSS close 1001 | Peer 离开；重新走 token→cookie 交换 |
| WSS close 1003 | 发了二进制帧；改为文本 JSON 帧 |
| WSS 断开 | 3s→60s 退避；重连后重放 open 流；保留 outbox |
| 网络切换 | 监听网络变化立即重连，不等待退避计时器 |

## 8. 质量门与发布接入

### 8.1 本轮可跑

- 插件骨架：`cd dsh-harmony-plugin && npm test`（离线）。
- App 骨架：当前只有契约与占位页；完整 HAP 构建在 DevEco 中执行 `hvigorw assembleHap`（Windows 为 `hvigorw.bat`）。
- 真机：`nova 14 活力版 7.0.0(26.0.0)` 已在 DevEco 设备列表选中；型号/系统版本写入验收记录，完整 UDID 不写仓库/issue。

### 8.2 审查通过后接入发布

1. 插件实现完成后必须先补齐 `dsh-harmony-plugin/install.ps1`（薄包装：找 node，调用 `install/install.mjs`）与 `install/install.mjs`（幂等：备份 profile `package.json`、写 `dependencies` 与 `dsh.profile.bundles`、优先 `pnpm install` 回退 `npm install`、不自动重启 dsh），语义参考 `dsh-weixin/install/install.mjs`。随后按 `docs/RELEASING.md` 两步提交：先提交插件内容与安装器取 sha，再把 `dsh-launcher/ecosystem.json` 的 `commit` 和 `sha256.install.ps1` 钉到该提交；同步 `dsh-launcher/src/ecosystem.ts` 的 PACKAGES / DEFAULT_ECOSYSTEM。
2. **HAP 纳入伞仓 Release**：根 CI 增加 HAP 构建与上传 job；签名证书/信任链作为仓库 secrets 管理，不进仓、不写 tag/notes。
3. 三方版本随下一次全量 tag 统一 bump；HAP 版本号与 tag 对齐。
4. 根 `README.md` 与 `docs/modules/README.md` 增加组件行；`docs/WORKLOG.md` 记录实施/验收。
5. 发布门：`TAG=vX.Y.Z node scripts/verify-release.mjs` 通过；Release 可见 HAP 与插件清单校验结果。

## 9. 实施里程碑与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 Spike | 真机 + 已有域名入口验证 token→cookie、RPC、WSS open | `nova 14` 完成扫码绑定→`/api/session/list`→WSS open |
| P1 绑定 MVP | 插件 connector account + CLI QR；App 扫码与状态页 | 插件页点连接→手机扫码→`binding.json` 出现单槽位设备 |
| P2 会话 MVP | App 会话列表/聊天/流式事件/outbox | 域名入口下完成一轮文本问答与断线重连 |
| P3 生命周期与发布准备 | 换绑覆盖、设置页、日志脱敏、HAP 签名 | 第二台扫码覆盖第一台；日志无凭据；HAP 可构建 |
| P4 发布接入 | 安装器 + 清单 sha/commit（含 `sha256.install.ps1`）+ CI 资产 + README/WORKLOG | `verify-release.mjs` 通过，Release 可见 HAP 与插件；`dsh-launcher pull` 可安装插件 |

## 10. 测试协同：远程 dsh agent 与用户执行说明

> 远程 dsh agent 是远端操作者，不是新组件，也不是消息中转。它按本节 runbook 在测试实例上部署、出码、观察与取证。
> 用户已明确：域名广域网已存在，部署/TLS/反代问题由 dsh 侧解决；本节不再把这些当问题抛回给用户。

### 10.1 角色边界

| 角色 | 负责 | 不负责 |
|---|---|---|
| 鸿蒙 App 侧/用户 | 在 DevEco 选中真机；待 HAP 就绪后安装并扫码；回传脱敏状态 | 不登录远程主机、不配置域名/TLS/反代 |
| 远程 dsh agent | 启停/部署 dsh、装插件、出 QR、读本地状态与日志、确认 session 事件 | 不改 `deepseek-harness` 源码、不碰生产 profile、不贴凭据 |
| dsh 部署侧 | 保证域名可达、TLS、反代 Host/Upgrade、cookie Path、`trusted-host` | 不要求 App 适配非标准认证 |
| 维护者 | 配置 HAP 签名 secrets、最终签核 | 不做日常取证 |

协作红线：

1. 只操作测试 profile / 测试工作区；执行前回报 `dsh version/commit`、`profile` 路径、`https://<domain>`。
2. 破坏性动作（重启 dsh、换绑覆盖、修改监听/TLS）必须先在协同请求里写明并获得确认。
3. 输出允许：`slotIdPrefix`、`rpcId`、`streamId`、`sessionId`、HTTP 状态码、WS close code、脱敏日志。
4. 输出禁止：cookie、完整 QR URL、`Authorization`/`Set-Cookie` 原文、真实密钥、完整设备标识。

### 10.2 环境与真机

- 域名广域网入口已存在；DNS/TLS/反代/`trusted-host` 属于 dsh 部署侧。
- 真机（用户截图确认）：`nova 14 活力版`，`7.0.0(26.0.0)`；完整 UDID 只留在 DevEco。
- 远程 agent 只需确认：入口可达、dsh 已安装插件、能执行 `harmony-cli`、能读取脱敏后的 `$DSH_HOME/harmony/binding.json`。
- 时间基准 UTC+8，用于对齐 App 与 dsh 日志。

### 10.3 远程 dsh agent runbook

不需要等待提问；按阶段执行并按 §10.4 回传。

```powershell
# ① 确认实例与环境（只回报脱敏值）
dsh --version
echo $env:DSH_HOME

# ② 确认 dsh 部署侧已按 docs/user/guide/public-deployments.md 配好域名/TLS/反代/trusted-host
#    本组件不负责这些配置，也不把它们抛回给用户。

# ③ 骨架阶段先确认插件可加载；实现后走 bundle 安装
node --test dsh-harmony-plugin/test/*.test.mjs

# ④ 实现后出二维码（骨架 CLI 当前返回 not-implemented 属预期）
node dsh-harmony-plugin/bin/harmony-cli.mjs pair --json
# 把 QR_URL 通过安全通道交给 App 侧，不贴 issue

# ⑤ App 扫码后确认单槽位绑定
node dsh-harmony-plugin/bin/harmony-cli.mjs status --json
# 只回报 slotIdPrefix / deviceIdPrefix / sessionId / status
```

阶段任务与交付物：

| 阶段 | 远程 dsh agent 的任务 | 交付证据（脱敏后） |
|---|---|---|
| P0 | 确认域名入口、部署侧配置、WSS 路径可用 | dsh commit、HTTP/WS 状态码、时间戳 |
| P1 | 装插件、出二维码、确认 `binding.json`；用第二台扫码验证覆盖 | `slotIdPrefix`、状态时间线、覆盖前后设备前缀 |
| P2 | 准备/清空测试 session；观察 `session/list`、`$events`/`session/follow`；按请求模拟断网或重启 | `rpcId`/`streamId`、事件序列、恢复时间 |
| P3 | 审计无凭据泄漏；检查 `harmony/*.json` 权限；确认 HAP 可构建 | 审计结论、权限输出、HAP 构建结果 |
| P4 | 从 launcher 清单安装插件并核对 sha/commit；核对 Release 资产 | 清单校验输出、安装日志、Release 资产列表 |

### 10.4 协同请求/响应格式

App 侧发起请求时至少给：

```text
requestId: harmony-p0-001
phase: P0 | P1 | P2 | P3 | P4
goal: 一句话目标
needFromRemote: 要远端 agent 做什么
exactCommands: 建议命令/UI 路径（可留空由 agent 决定）
expectedEvidence: 希望拿回的字段
redaction: 明确禁止输出的字段
deadline: 期望回传时间
```

远程 agent 回传时至少给：

```text
requestId: harmony-p0-001
status: done | blocked | need-approval
dshCommit / profile / httpsUrl
evidence: [...]
redacted: true
nextAction: 需要 App 侧或维护者做什么
```

若 `status=blocked` 且 10 分钟内无法解除，或需要改代码/配置才能继续，按 §10.5 提 issue。

### 10.5 Issue 提交规则

- 仓库：只在伞仓 `kuaizhongqiang/dsh-ecosystem` 提 issue。
- 标题前缀：`[harmony][<阶段>] <现象一句话>`。
- 建议 labels：`harmony`、`test`、`remote-dsh`、`blocked`、`needs-info`；不存在由维护者创建或指定。
- 谁先发现谁提；Issue 必须同时包含 App 侧与远端侧待办。
- 若曾贴出 cookie/完整 QR：立即编辑删除，并通过下一次扫码覆盖绑定；记录覆盖时间。

Issue 正文模板：

```markdown
## 目标 / 验收点
-

## 环境
- dsh version / commit:
- plugin version / commit:
- 远程 OS / 测试 profile:
- 部署：https 域名 / 反代 / trusted-host（不贴 token）:
- HarmonyOS 真机：nova 14 活力版 / 7.0.0(26.0.0)（不写完整 UDID）:
- 复现时间（UTC+8）:

## 步骤
1.
2.

## 期望 / 实际
- 期望:
- 实际（HTTP 状态 / WS close code / 错误文本）:

## 证据（必须脱敏）
- rpcId / streamId / slotIdPrefix / sessionId:
- 日志片段（已删除 cookie、完整 QR URL、Authorization、Set-Cookie）:

## 需要远程 dsh agent 继续做什么
- [ ]

## 需要 App 侧继续做什么
- [ ]

## 安全确认
- [ ] 已检查无 cookie/QR 原文泄漏
- [ ] 如曾泄漏：已通过下一次扫码覆盖绑定，时间：____
```

关闭条件：双侧证据都附在 issue 且阶段验收通过；只修一侧不关。

### 10.6 可直接派发给远程 dsh agent 的任务提示词

```text
你是 dsh-harmony 验收的远程 dsh agent。只操作测试 profile / 测试工作区，不碰生产 profile，
不改 deepseek-harness 源码。按 docs/HARMONY-DIRECT-DESIGN.md §10.3 的 runbook 执行部署确认、
插件安装、harmony-cli 出二维码、状态/日志读取、session 事件确认与换绑覆盖。
不需要等待提问；每完成一步就按 §10.4 回传。

每次回复格式：requestId / status(done|blocked|need-approval) / dshCommit / profile /
evidence[] / redacted:true / nextAction。

禁止输出 cookie、完整 QR URL、Authorization/Set-Cookie 原文、真实密钥、完整设备标识；
只输出 slotIdPrefix、rpcId、streamId、sessionId、状态码与脱敏日志。
配对是持久单槽位：下一次扫码覆盖旧设备，没有过期/刷新/revoke。
破坏性动作（重启 dsh、换绑覆盖、改监听/TLS）先请求批准。
遇到阻塞 10 分钟未解或需要改代码/配置，按 docs/HARMONY-DIRECT-DESIGN.md §10.5 提 issue，并把链接回传。
```

### 10.7 用户执行说明（需要你做什么、怎么做）

**现在不需要你做**：

- 不需要回答域名/TLS/反代细节：已有域名广域网，部署问题由 dsh 侧解决。
- 不需要研究子模块：已调研并写入 §3.4。
- 不需要决定扫码、提示词、是否发布：已定案。
- 不需要现在开始实现或改 CI：你还没允许开工。

**你现在只需确认一件事**：

- DevEco 设备选择器保持选中截图里的真机 `nova 14 活力版 / 7.0.0(26.0.0)`，不要选模拟器。该信息已写入方案，完整 UDID 不入库。

**后续每阶段你要做的动作**：

| 时机 | 你做什么 | 怎么做 | 你只需回传什么 |
|---|---|---|---|
| P0 真机验证 | 用 DevEco 把 HAP 运行到真机 | 设备选 `nova 14 活力版`；不要选 Mate 90 Pro 等模拟器 | `done/blocked` + 状态码；不贴 cookie/QR |
| P1 配对 | 用 App 扫远程 agent 给的二维码 | QR_URL 由远程 agent 通过安全通道给；扫完看 App 状态 | `bound` / `replaced` / `failed` + 时间 |
| P2 会话 | 在 App 里发一条测试消息 | 发纯文本，等流式输出 | `rpcId`/`streamId`/截图描述；不贴凭据 |
| P3 换绑 | 用第二台设备或第二次扫码覆盖 | 按远程 agent 指示扫码 | 覆盖前后 `slotIdPrefix` 与时间戳 |
| P4 发布 | 维护者配置 HAP 签名 secrets | secrets 不进仓；具体由 CI 配置 | 不需要你贴任何 secret |

**遇到问题的唯一动作**：按 §10.5 模板在伞仓提 issue，并把 issue 链接回给远程 agent；不要口头描述「连不上」而不给环境和证据。

## 11. 审查结论与剩余执行项

已确认，不再作为问题：

1. 持久单槽位配对；下一次扫码覆盖旧设备。
2. 真机信息来自截图：`nova 14 活力版 / 7.0.0(26.0.0)`。
3. 域名广域网已存在；部署问题由 dsh 侧解决。
4. 子模块已调研；认证/WSS/插件边界见 §3.4。
5. 不做专用提示词 / preset；HAP 与插件都发布。
6. 远程 agent 现在可测；用户动作见 §10.7。

剩余执行项（不是决策题）：

- 发布前由维护者配置 HAP 签名 secrets。
- 实施阶段按 §8 改 CI / 清单 / 三方版本，并先补齐插件 `install.ps1` / `install/install.mjs`。
- 真机 API 风险按 §3.4.5 逐项验证，结果写验收记录；其中 fragment 可获取性为 P0 spike 首要项。
- P2 实施前以 `deepseek-harness` 当前 commit 核对 `session/list` / `session/create` / `session/prompt` / `session/follow` 等方法名与 payload，避免按旧名实现。

## 12. 初始化落地清单

根级工程元数据（让 IDE 识别整个工程，不承载业务逻辑）：

- `oh-package.json5`（DevEco 26 / `modelVersion: 26.0.0`，`devDependencies`: `@ohos/hypium@1.0.25`、`@ohos/hamock@1.0.0`）
- `oh-package-lock.json5`（ohpm 生成并应提交，锁定依赖版本与 integrity）
- `build-profile.json5` / `hvigorfile.ts` / `hvigor/hvigor-config.json5` / `code-linter.json5`
- `AppScope/app.json5` / `AppScope/resources/base/element/string.json` / `AppScope/resources/base/media/{background,foreground,layered_image}`
- `.gitignore`（忽略 `oh_modules` / `build` / `.hvigor` / `.cxx` / `.preview` / `*.hap` / `*.hsp` / `*.har` / 签名材料 / IDE 本地配置；实际规则分三行写）

业务模块（仍在用户指定路径）：

- `dsh-harmony-app/README.md` / `LICENSE` / `.gitignore` / `oh-package.json5` / `hvigorfile.ts` / `build-profile.json5` / `obfuscation-rules.txt`
- `dsh-harmony-app/src/main/module.json5` / `src/main/ets/entryability/EntryAbility.ets` / `src/main/ets/pages/Index.ets` / `src/main/ets/transport/contracts.ets`
- `dsh-harmony-app/src/main/resources/base/{element,media,profile}/...`
- `dsh-harmony-plugin/README.md` / `LICENSE` / `.gitignore` / `package.json` / `cordis.patch.yml` / `index.mjs` / `bin/harmony-cli.mjs` / `src/config.mjs` / `test/smoke.test.mjs`
- `docs/HARMONY-DIRECT-DESIGN.md`（本文件） / `docs/WORKLOG.md`

`build-profile.json5` 的 `modules[0].srcPath` 指向 `./dsh-harmony-app`，所以 IDE 识别为根工程、业务代码仍只在指定子路径。
依赖已通过 `ohpm install --all` 拉取到 `oh_modules/`；锁文件提交，安装目录忽略。
骨架未包含任何真实 cookie、证书或设备标识；尚未实现业务逻辑，未改 CI 或清单。
