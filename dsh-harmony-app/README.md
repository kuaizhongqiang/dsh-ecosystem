# dsh-harmony-app

> 状态：**已实现（P1 配对 / P2 会话 MVP / P3 设置与脱敏）**。`hvigorw assembleHap` 本机通过（未签名 HAP）；
> 真机与远程实例联调待验收，见 umbrella issue #104–#109。

鸿蒙系统（HarmonyOS / ArkTS）上的 dsh 远程壳：粘贴配对链接 → 换取 dsh 会话凭据 → 单槽位绑定 →
会话列表 / 聊天 / 设置，直连远程 dsh 的 `HTTPS + WSS`。不经过微信 iLink / MCP / 任何第三方消息中转。

- 方案：[`../docs/HARMONY-DIRECT-DESIGN.md`](../docs/HARMONY-DIRECT-DESIGN.md)
- 目录形态：伞仓普通目录（无嵌套 `.git` / `.gitmodules`）
- 凭据红线：cookie 存 Asset Store（安全存储），`launch-token.json` / `connections.json` 永不入仓
- 配对语义：持久单槽位；下一次扫码覆盖，没有过期、刷新、撤销

## 工程结构

根级工程元数据（IDE 识别整个工程，不承载业务逻辑）：

```text
dsh-ecosystem/
├── oh-package.json5
├── build-profile.json5          # modules[0].srcPath = ./dsh-harmony-app
├── hvigorfile.ts / hvigor/hvigor-config.json5
├── code-linter.json5
└── AppScope/
```

业务模块：

```text
dsh-harmony-app/src/main/
├── module.json5
├── ets/
│   ├── entryability/EntryAbility.ets
│   ├── pages/
│   │   ├── Index.ets             # 按本地绑定状态路由
│   │   ├── PairPage.ets          # 粘贴配对链接 → token→cookie → session/create → 绑定消息
│   │   ├── SessionListPage.ets   # session/list
│   │   ├── ChatPage.ets          # session/prompt + session/follow（mux）+ 待发箱
│   │   └── SettingsPage.ets      # 端点 / 前缀 / 会话 / 清除本机绑定
│   ├── transport/
│   │   ├── contracts.ets         # 信封、帧、请求/响应类型
│   │   ├── pairing.ets           # QR v3 链接解析（base64url fragment）
│   │   ├── auth.ets              # GET /?token= → 303 + Set-Cookie（maxRedirects:0）
│   │   ├── rpc.ets               # POST /api/{ns}/{method} + client-request 信封
│   │   ├── mux.ets               # /api/remote.mux 文本 JSON 帧
│   │   ├── reconnect.ets         # 3s→60s 退避
│   │   ├── device.ets            # deviceId + EC P-256 设备公钥（ECC256 + Base64Helper）
│   │   └── urls.ets              # api/mux/authority 推导
│   ├── storage/
│   │   ├── binding.ets           # preferences（非密）
│   │   └── secure.ets            # Asset Store Kit（cookie / 设备私钥）
│   └── util/redact.ets           # hilog 脱敏
└── resources/base/{element,media,profile}/
```

## 构建

DevEco Studio 26 / SDK `26.0.0`。命令行（本仓验证过）：

```powershell
$env:DEVECO_SDK_HOME = 'D:\Harmony\DevEco Studio\sdk'
$env:PATH = 'D:\Harmony\DevEco Studio\tools\node;D:\Harmony\DevEco Studio\jbr\bin;' + $env:PATH
& 'D:\Harmony\DevEco Studio\tools\hvigor\bin\hvigorw.bat' --mode module -p product=default -p buildMode=debug assembleHap --no-daemon
```

产物：`dsh-harmony-app/build/default/outputs/default/entry-default-unsigned.hap`（未签名）。
需要签名时由维护者在 DevEco 配置证书或由发布 CI 用仓库 secrets 注入；签名材料不进仓。

`java` 必须可用（DevEco 自带 JBR 在 `D:\Harmony\DevEco Studio\jbr\bin`），否则 `PackageHap` 会报
`spawn java ENOENT`。

## 真机

截图确认：`nova 14 活力版 / 7.0.0(26.0.0)`，完整 UDID 只留在 DevEco，不写仓库/issue。

配对入口：当前 SDK 不含 Huawei Scan Kit，**二维码扫描 API 不可用**；`PairPage` 采用「粘贴/分享整条配对链接」。
链接里含 `#dsh-harmony-v3=` fragment，解析在 `transport/pairing.ets`。若后续接入扫描能力，只需把扫描文本交给
`parsePairLink`。这是 design §3.4.5 第 7 项（fragment 可获取性）的结论：改用整链接输入。

## 已知限制（待真机/联调确认）

- `Set-Cookie` 通过 `@ohos.net.http` 的 `response.cookies` + `maxRedirects:0` 读取；需真机确认 303 场景下可拿到。
- `Host` 头由系统控制，App 无法伪造；依赖部署侧 `--trusted-host` 与反代保留 `Host`。`Origin` 显式发送为同 authority。
- 只支持带 Cookie 的 WSS 握手；二进制帧不发送（服务端会 close 1003）。
- 流式助手文本按 `session/follow` item 的 `text` 字段启发式提取；精确帧形状待 P2 联调后固化。
- 暂不支持 Cloudflare Access 的自定义额外请求头（需要动态 header 的容器化封装）。
