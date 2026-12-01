# 008 连接与二维码的 UX 落点（已核实限制）

> 结论：**第三方插件不能新增 Remote 命名空间**，所以「设置页里点按钮刷新二维码」做不到动态交互。
> 二维码/授权走 dsh 原生的 **connector account（插件页账号卡片）** + CLI shim；设置页只负责配置。

## 1. 为什么不能用「自定义 Remote 命名空间」

`@deepseek-ai/dsh-api-remotes/client` 的 `apply()` 里是**固定列表**：

```ts
for (const contribution of [productAnalyticsRemote, …, connectorAccountsRemote, …, settingsControllerRemote, …])
  await ctx.remote.$mount(contribution)
```

Remote 命名空间由 Typert 代码生成（`/remote` 产物）并编进 web 客户端；插件在运行时**无法追加**。
客户端页面能用的只有这些既有命名空间（`settings`、`commands`、`connectorAccounts`、`session`…）。

## 2. 正确的连接 UX：connector account（与飞书/企微同一处）

`@deepseek-ai/dsh-cli-account` 的 `ctx.cliAccounts.register(registration)` 正是为此设计：

| 字段 | 用法 |
|---|---|
| `name: 'weixin'` | 插件短名；运行时上下文键 `weixin:cli` |
| `packageName` | 本插件包名（插件页对应卡片） |
| `cli` | `{ product, program, executable: <包内 bin 的绝对路径> }` |
| `account` / `check` | 未授权时的状态对象；页面打开时自动跑的检查 |
| `operations(text)` | 页面按钮：`connect` / `check` / `disconnect` |
| `perform(kind, control, signal)` | `control.run` 跑 CLI 命令、`control.offer(url)` 展示授权链接、`control.publish(account)` 更新状态、`control.stage(phase)` 显示阶段 |
| `authorizationHosts` | 只允许这些 HTTPS 域的链接被 `offer`（`ilinkai.weixin.qq.com`、`weixin.qq.com` 及其子域） |
| `present(view, text)` / `dictionaries` | 卡片文案（中英） |

配套 CLI（包内 `bin/weixin-cli.mjs`，纯 Node、无依赖）：

```
weixin-cli auth status --json      → { authorized, botIdPrefix, needsRescan }
weixin-cli auth login --json       → 逐行输出 QR 链接（供 control.onLine 抓取 → offer）
weixin-cli auth logout --json
weixin-cli status --json           → 账号/连接/窗口/队列（设置页与会话工具共用）
```

- `connect` 操作：`control.run('auth login --json', { awaitsUser: true, onLine })`，把 `qrcode_img_content` 交给 `control.offer(url)`；
  命令等待用户扫码（CLI 内部轮询 8 分钟），成功后 CLI 自己写 `$DSH_HOME/weixin/accounts.json` 并输出 `{authorized:true,botIdPrefix}`。
- 用户看到的是插件页上的**授权链接**（点开即二维码页面），与企微连接体验一致。
- 插件页的「检查/重新连接/断开」由 `operations`/`present` 驱动，无需自定义 Remote。

## 3. 设置页（Settings → 微信）的职责

只做**配置**，读写走既有的 `settings` 命名空间（`ctx.configForms.get('weixin')` / `set`）：

- 行为：`defaultPreset`、`model`、流式参数、自动新会话；
- 安全：白名单、审批超时、每日上限、媒体上限、工具黑名单；
- 通知：回合结束/错误、静默时段；
- 诊断：读取 `log.level` + 静态说明（"连接状态见 插件 → 微信"），**不做动态刷新**。

连接/二维码按钮的文案指向「插件 → 微信」页，附一句说明；不要在设置页假装能刷新。

设置页字段的可编辑性来自 Cordis `Config` 的 `.volatile()` 标记：`settings` 只投影 volatile 字段，未标记的字段既不可见也不可写。这是 #68 声明 `Config` 时必须满足的条件，客户端无法绕过。

## 4. 会话内的兜底

Host 工具 `wechat_login`（model-facing）：返回当前二维码链接与状态（不落盘、不进日志），
用户在手机旁没开插件页时，可以让 agent 在对话里给链接。设置页/文档都提示这条兜底路径。

## 5. 影响

- #75 的范围收窄为「设置页配置」；连接卡片属于 #68 的 `cliAccounts.register` 实现。
- #78 安装后验证点改为：**插件 → 微信** 出现账号卡片且可连接；Settings → 微信 可保存配置。
- 这条限制要写进 README 的「已知限制」，避免用户以为是 bug。
