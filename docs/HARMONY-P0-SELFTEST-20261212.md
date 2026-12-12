# 鸿蒙直连壳 · P0 服务端侧自测记录（2026-12-12）

> 角色：远程 dsh agent（只做测试与取证，不改实现）。依据 `docs/HARMONY-DIRECT-DESIGN.md` §10.3 runbook。
> 范围：**不依赖 HarmonyOS 真机**的部分。真机扫码与 App 传输层仍待 App 侧完成（#104）。

## 0. 结论

- 服务端链路（`token→cookie` / `/api` / `WSS /api/remote.mux`）在当前部署上**全通**：11 项通过，1 项按设计预期“失败”并定性为**文档漂移**（D2）。
- 插件自身运行**全通**：离线单测 53/53；CLI `pair` / `status` / `devices` / `bind` 行为与状态机符合 §4.3。
- 发现 3 个插件侧问题，已开 issue：#110（引擎版本）、#111（日志权限）、#112（`pair --json` 含完整 QR）。
- **未覆盖**：真机侧 §3.4.5 七项、插件在运行中 dsh 的激活（connector 卡片 / `harmony_status` 工具 / `agent/pre-step` 拦截），后者需要重启 dsh，尚未执行。

## 1. 环境

| 项 | 值 |
|---|---|
| dsh version / commit | `0.3.0-alpha.1` / `5bd110c7c8` |
| 插件 | `@kuaizhongqiang/dsh-harmony@0.1.0` / commit `3733c82` |
| DSH_HOME / profile | `/home/kuai/.dsh` / `/home/kuai/.dsh/profiles/web` |
| 公网入口 | `https://dsh.kuai-private.top`（Cloudflare Tunnel → nginx `dsh-tunnel` 127.0.0.1:3082 → dsh 127.0.0.1:3080） |
| 反代行为 | 保留 `Host` 与 `Upgrade`/`Connection`；TLS 在反代侧终结 |
| 时区 | UTC+8 |

## 2. 方法

真机未就绪，因此用 Node 脚本（`ws@8.21.3`）按 §5.2 逐项重放 App 将来要发出的请求，把**服务端期望值**钉死，App 侧实现时可以照着对表。脚本：`scripts/harmony-p0-probe.mjs`，只读操作，不建会话、不改任何数据。

launch token 只在进程内使用（从 `journalctl` 取，不落盘、不入仓、不入 issue）。

## 3. 链路结果

一次干净运行（`results: 11 passed / 1 failed`，耗时 58s）：

| # | 检查 | 期望 | 实测 | 结论 |
|---|---|---|---|---|
| E1 | `GET /` 无 token | 401 | 401 | ✅ |
| E2 | `GET /?token=<launch>` | 303 + `Set-Cookie` | 303，`Location: ./` | ✅ |
| E2b | cookie 名 | `dsh-auth-` + base64url(sha256(authority)) | 一致（52 字符） | ✅ |
| E2c | cookie 属性 | HttpOnly/Path=/ | `HttpOnly Secure=false SameSite=Strict Path=/ host-only Max-Age=2592000` | ⚠️ D1 |
| E3 | `POST /api/session/list` 带 cookie | 200 | 200，`type=server-response`，`ok=true`，604 条 | ✅ |
| E4 | 同上不带 cookie | 401 | 401 | ✅ |
| E5 | 非信任 `Host` | 403 | 403 | ✅ |
| E6 | 跨站 `Origin` | 403 | 403 | ✅ |
| E7 | `wss://…/api/remote.mux` 握手 | 101 | 101 | ✅ |
| E7c | server Ping | ~2s 一次 | 首个 Ping 在握手后 ~1.2s；11s 窗口内 2 次 | ✅ |
| E7d | mux `open $events` 文本帧 | downlink `ready` | 收到 `ready`（含 `clientId`、`host.home`） | ✅ |
| E8 | 二进制帧 | close 1003 | 1003 `text messages required` | ✅ |
| E9 | 同 cookie 并发第二个 mux | 409（§3.4.3） | 101 | ❌ **见 D2（设计已过时）** |

## 4. 设计漂移（App 侧实现必须按本节，不要按 §3.4.3 / §5.2 原文）

### D1 v1 cookie 不带 `Secure`

`requestAudience`/`secure` 只看**接收请求的监听器**是否终结 TLS。本部署 dsh 听 `127.0.0.1:3080`（http），TLS 在 Cloudflare/nginx 侧终结，所以签出的 cookie `Secure=false`。

→ App 不能靠“有没有 `Secure`”判断链路是否安全；也不要假设回送的 cookie 带该属性。

### D2 409「同一 API cookie 重复占用 socket」已不存在

当前 commit 的 `packages/client/connection` 与 `packages/api/gateway` 全文已无 409 分支；实测同 cookie 第二个 mux 直接 101（多个 socket 可共存）。

→ App 侧重连状态机不要再写 409 分支；反过来，**必须自己保证同一时刻只保留一个 mux**，否则同一 Peer 上会出现重复的流。

### D3 远程 RPC payload 形状是 `{ args: { _request: … } }`

- HTTP：`POST /api/session/list`，`{"type":"client-request","rpcId":"…","method":"session/list","payload":{"args":{"_request":{}}}}`
- mux：`{"type":"open","streamId":"…","endpoint":"$events","payload":{"args":{}}}`

直接发 `payload: {}` 会得到 `gateway/arguments-invalid: missing "_request"`。

## 5. 插件自身运行（不依赖真机、不碰生产数据）

### 5.1 离线单测

`cd dsh-harmony-plugin && node --test test/*.test.mjs` → **53 passed / 0 failed**。

### 5.2 CLI 全命令（隔离 `--dsh-home /tmp/harmony-selftest`）

| 场景 | 结果 |
|---|---|
| `pair --json --no-wait` | 输出 `QR_URL <url>`；fragment 解码为 `{v:3,slotId,pluginPubKey}`；`loopback=false` |
| `status --json` | 仅前缀字段（`slotIdPrefix`、`deviceKeyPrefix`、`devicePubKeyPrefix`），无凭据 |
| `devices --json` | 0 台 → 1 台 |
| `bind` 首绑 | `status=bound`，写 `binding.json`（9 个字段：slotId/deviceKey/devicePubKey/name/sessionId/status/boundAt/updatedAt/version） |
| 同设备 + 同 nonce 重放 | `idempotent:true`，不重复建会话 |
| 第二台设备 + 新 nonce | `status=bound` 且 `replacedDeviceKeyPrefix` 非空（换绑语义正确） |
| 错误 `slotId` | `SLOT_MISMATCH`，退出码 4 |
| 已用 nonce + 换设备 | `NONCE_REPLAYED`，退出码 4 |
| 非法 `devicePubKey` | `INVALID_DEVICE_KEY`，退出码 4 |
| 缺 base-url / 缺 token / 非法 URL | `NO_PUBLIC_URL`(3) / `NO_LAUNCH_TOKEN`(3) / `INVALID_BASE_URL`(2) |

### 5.3 落盘与权限

```
700 <DSH_HOME>/harmony
600 <DSH_HOME>/harmony/pair-state.json
600 <DSH_HOME>/harmony/binding.json
600 <DSH_HOME>/harmony/state.json
664 <DSH_HOME>/harmony/harmony.log     ← 与 §4.5「文件 0600」不符，见 #111
```

凭据审计：`grep -rliE "cookie|bearer|FAKE-TOKEN" /tmp/harmony-selftest` 无命中 —— **插件自身不落 token/cookie**，这一点符合设计。

## 6. 时延与稳定性观察（对 App 超时/重试参数有用）

- `/api/session/list` 单跳 RTT：**1.3s – 13.2s**（同一小时内的多次运行），Cloudflare 隧道抖动明显。
- WSS 握手耗时：**1.1s – 8.4s**；出现过一次 `socket hang up`，重试即成功。
- 首个 server Ping 到得可能晚于 2s（隧道缓冲），但其后保持 ~2s 间隔。

→ App 侧建议：HTTP 超时 ≥15s；WSS 首连至少重试 2 次（间隔 ~1.5s）；不要把首次失败当致命错误。

## 7. 本次开出的问题

| issue | 摘要 |
|---|---|
| #110 | `engines.dsh` 只写 `^0.2.3-alpha.3`，与运行时 `0.3.0-alpha.1` 不匹配（`dsh-weixin` 已写成 `^0.2.3-alpha.3 \|\| ^0.3.0-alpha.1`） |
| #111 | `$DSH_HOME/harmony/harmony.log` 权限 0664，违反 0600 约定 |
| #112 | `pair --json` 输出含完整 QR（内含 launch token），与 README「输出只含前缀」冲突 |

P0 服务端证据已回传 #104；真机侧结论仍待 App 侧。

## 8. 未覆盖（待 App 就绪后执行）

1. 真机 §3.4.5 七项：fragment 可获取性、303/`Set-Cookie` 手动处理、cookie 持久化、`Host`/`Origin` 精确设置、WSS 带自定义 `Cookie`、文本帧、HTTPS/HTTP cookie 不串用。
2. 插件在运行中 dsh 的激活：connector 卡片、`harmony_status` / `harmony_devices` 工具面、`agent/pre-step` 对 `DSH_HARMONY_BIND_V1` 的拦截（需要装插件 + 重启 dsh）。
3. 单槽位换绑的真机验证（第二台设备扫码覆盖）。

## 9. 复现

```bash
# 1) 链路探针（只读；token 从日志取，不落盘）
TOKEN=$(journalctl --user -u dsh.service --no-pager -n 600 \
  | grep -oP 'dsh web: http://127\.0\.0\.1:3080/\?token=\K[^ ]+' | tail -1)
DSH_LAUNCH_TOKEN="$TOKEN" \
DSH_HARNESS_DIR=/path/to/deepseek-harness \
  node scripts/harmony-p0-probe.mjs

# 2) 插件离线单测
cd dsh-harmony-plugin && node --test test/*.test.mjs

# 3) CLI 自测（隔离目录，不影响真实 DSH_HOME）
node bin/harmony-cli.mjs pair --json --no-wait --dsh-home /tmp/harmony-selftest \
  --base-url https://<domain> --token <fake>
node bin/harmony-cli.mjs status --json --dsh-home /tmp/harmony-selftest
```

## 10. 脱敏声明

本文不含 cookie、完整 QR URL、`Authorization`/`Set-Cookie` 原文、launch token、完整设备标识。
issue 中出现的 token 均为本地假值（`<LAUNCH-TOKEN>` 占位）。CLI 自测使用隔离目录，未触碰真实 `$DSH_HOME/harmony`。
