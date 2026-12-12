# dsh-harmony — 鸿蒙直连壳（App + 插件）

> 代码在伞仓普通目录 [`dsh-harmony-app/`](../../dsh-harmony-app/) 与
> [`dsh-harmony-plugin/`](../../dsh-harmony-plugin/)；设计与验收标准见
> [`docs/HARMONY-DIRECT-DESIGN.md`](../HARMONY-DIRECT-DESIGN.md)。
> 里程碑 **M11**，issue #104–#109。

## 角色

| 目录 | 角色 | 形态 | 运行时位置 |
|---|---|---|---|
| `dsh-harmony-plugin/` | 远端 dsh 进程内插件：单槽位配对状态、connector 卡片、`harmony_*` 状态工具、`harmony-cli` | Node/Cordis bundle（`@kuaizhongqiang/dsh-harmony`） | 远程 dsh web profile |
| `dsh-harmony-app/` | 鸿蒙 ArkTS 壳：配对、会话列表、聊天、设置 | HarmonyOS Stage 工程模块（HAP） | 鸿蒙手机 |

链路：**App →（已有域名 + TLS 反代）→ dsh 自带 `/api` 与 `/api/remote.mux` → dsh 本体**。
插件不转发消息体、不自建 HTTP/WS 路由、不签 cookie；认证完全走 dsh 原生机制。

## 关键事实（不得漂移）

- **配对是持久单槽位**：扫码后一直有效，直到下一次扫码覆盖；没有过期、刷新、撤销。
- token→cookie 用根路径 `GET /?token=`（303 + `Set-Cookie`，v1 cookie，跨 dsh 重启有效）；**不用 `/connect`**。
- WSS `/api/remote.mux` 只认请求头 cookie，不接受 query token；只接受文本帧（二进制 close 1003）。
- 插件只声明 `inject: ['tools','cliAccounts']`；`webServer` / `connection` 是 core 服务，插件不能替代认证。
- 运行时状态 `$DSH_HOME/harmony/{pair-state,binding,state}.json`（目录 0700 / 文件 0600），只存
  `slotId` / `deviceKey`(sha256) / 设备公钥 / `sessionId` / 状态；**永不存 cookie、launch token、完整 QR**。

## 质量门

```powershell
# 插件：离线单测（无网络、无 dsh）
cd dsh-harmony-plugin; npm test

# App：需要 DevEco SDK 26 与 java
$env:DEVECO_SDK_HOME = 'D:\Harmony\DevEco Studio\sdk'
$env:PATH = 'D:\Harmony\DevEco Studio\tools\node;D:\Harmony\DevEco Studio\jbr\bin;' + $env:PATH
& 'D:\Harmony\DevEco Studio\tools\hvigor\bin\hvigorw.bat' --mode module -p product=default -p buildMode=debug assembleHap --no-daemon

# 伞仓发布门（清单 sha/commit + 三方版本一致）
node scripts/verify-release.mjs
```

## 安装（远端 dsh）

```powershell
# launcher 清单安装（P4 之后）
dsh-launcher pull --plugins dsh-harmony
# 或手动
node dsh-harmony-plugin/install/install.mjs
```

安装器只改 profile `package.json`（dependency + `dsh.profile.bundles`）并跑 `pnpm install`（回退 npm），
**不自动重启 dsh**。

## 发布接入

- 插件：`install.ps1` 已在 `dsh-launcher/ecosystem.json` 登记（`dir=dsh-harmony-plugin`，钉 `commit` 与 `sha256.install.ps1`）。
- HAP：根 CI `release.yml` 的 `harmony-hap` job 构建未签名 HAP 并上传 Release 资产；签名证书走仓库 secrets。
- 版号：HAP `versionName` 与伞仓 tag 对齐；三方组件版本随全量 tag 统一 bump。

## 已知待验收（P0/P2）

| 项 | 状态 |
|---|---|
| HarmonyOS http 客户端 303 + `Set-Cookie` 读取（`response.cookies` + `maxRedirects:0`） | 待真机 |
| WSS 握手自定义 `Cookie` 头与 Pong/close code 观察 | 待真机 |
| `agent/pre-step` 在真实 profile 里收到 `session/prompt` 控制消息 | 待远程实例 |
| `session/follow` item 的助手文本帧形状 | 待远程实例（P2） |
| 二维码扫描 SDK（OpenHarmony SDK 无 Scan Kit） | 结论：改用整链接粘贴，已实现 |

完整 runbook 与证据格式见设计文档 §10。
