# dsh-harmony-plugin

> 状态：**已实现（P1 绑定 MVP / P3 安装器）**。插件离线单测 53 项通过；真机与远程实例联调（P0/P2）待验收，
> 见 umbrella issue #104–#109。

远程 dsh 侧的轻量插件：

- 在「插件 → 鸿蒙」注册 connector account，生成配对入口（UX 参考 `dsh-weixin`）；
- 维护**持久单槽位绑定**（`$DSH_HOME/harmony/*.json`）与设备到会话的映射；
- 提供 `harmony_status` / `harmony_devices` 两个只读状态工具；
- 在 `agent/pre-step` 上识别 `DSH_HARMONY_BIND_V1` 控制消息并**拒收**（不进聊天记录、不产生 assistant 回复）；
- **不转发 App 与 dsh 之间的消息体**：App 直连 dsh 自带 `/api` 与 `/api/remote.mux`。

- 方案：[`../docs/HARMONY-DIRECT-DESIGN.md`](../docs/HARMONY-DIRECT-DESIGN.md)
- 包名：`@kuaizhongqiang/dsh-harmony`，bin：`harmony-cli`
- 目录形态：伞仓普通目录（无嵌套 `.git` / `.gitmodules`）
- 配对语义：扫码后一直有效，直到下一次 App 扫码覆盖；无过期、刷新、独立 revoke

## 结构

```text
dsh-harmony-plugin/
├── README.md / LICENSE / .gitignore
├── package.json / cordis.patch.yml
├── index.mjs                 # name/version/inject/Config/apply + createHarmonyService
├── bin/harmony-cli.mjs       # pair / status / devices / bind（Windows 另有 .cmd shim）
├── install.ps1               # launcher 入口（薄包装）
├── install/install.mjs       # 幂等安装器（备份 + 改 profile + pnpm/npm install，不重启）
├── src/
│   ├── config.mjs            # 配置面（无 TTL 旋钮）
│   ├── paths.mjs             # $DSH_HOME/harmony 约定 + 原子写（0600/0700）
│   ├── log.mjs               # 脱敏日志（token/cookie/QR 片段）
│   ├── devices.mjs           # pair-state.json / binding.json / state.json
│   ├── pairing.mjs           # 单槽位状态机 + QR v3 + 绑定校验
│   ├── binding.mjs           # DSH_HARMONY_BIND_V1 解析与 pre-step 监听
│   ├── tools.mjs             # harmony_status / harmony_devices
│   └── cli.mjs               # connector account（插件页卡片）
└── test/*.test.mjs           # 离线单测
```

## 质量门

```powershell
cd dsh-harmony-plugin
npm test
```

离线覆盖：配对状态机、QR v3 片段与 token 位置、幂等/换绑/脏槽位/重放、原子写与权限、
控制消息解析与 pre-step 拒收、工具 schema、日志脱敏、CLI（含 launch-token.json 解析与退出码）。

## 安装

launcher 侧（`dsh-launcher pull --plugins dsh-harmony`）会执行 `install.ps1`，它只做：

1. 备份 profile `package.json`；
2. 写 `dependencies["@kuaizhongqiang/dsh-harmony"] = "file:<repo>/dsh-harmony-plugin"`；
3. 把包加入 `dsh.profile.bundles`；
4. 在 profile 内 `pnpm install`（回退 `npm install`）。

**不自动重启 dsh**。手动等价命令：

```powershell
node dsh-harmony-plugin/install/install.mjs            # 安装
node dsh-harmony-plugin/install/install.mjs --check    # 只检查
node dsh-harmony-plugin/install/install.mjs --uninstall
```

## 出码

```powershell
# 基地址 = 公网入口；token = dsh 启动凭据（也可由 launcher 写的 launch-token.json 提供）
node dsh-harmony-plugin/bin/harmony-cli.mjs pair --json --base-url https://<域名> --token <token>
node dsh-harmony-plugin/bin/harmony-cli.mjs status --json
node dsh-harmony-plugin/bin/harmony-cli.mjs devices --json
```

`pair` 先打印 `QR_URL <url>`，再打印 `PAIR_CODE <XXXX-XXXX>`（可读配对码，见设计 §4.2.1），
默认等待扫码 10 分钟；配对槽位本身**不过期**。

dsh 的插件页连接器卡片**不画二维码**（只把链接用 `window.open` 打开），所以卡片在等待阶段用
`display.notes` 显示**配对码**与**整条配对链接**——把其中任意一个交给鸿蒙 App 即可绑定：

```powershell
# 用配对码完成绑定（回退路径，无需扫码）
node bin/harmony-cli.mjs bind --json --code K7QM-3ZPA   --device-pubkey <base64url> --nonce <base64url> --name "nova 14 活力版"
```

`status --json` 在 `waiting` 阶段会带上 `pairCode`；绑定完成后不再返回该字段。
输出只含 `slotIdPrefix` / `deviceKeyPrefix` / `sessionId`，不含 cookie 与完整 QR。

## 边界

- 仅声明 `inject: ['tools', 'cliAccounts']`；不声明 `webServer` / `connection` / `remote`。
- 不存配对凭据原文/完整 QR；只存 `slotId`、`deviceKey`(sha256)、设备**公钥**、`sessionId`、状态。
- 不改 `deepseek-harness`；不在组件内建 CI workflow。
- 真机/远程实例待验收项：`agent/pre-step` 在真实会话里的挂载、`session/prompt` 控制消息的实际路由、
  HarmonyOS http 客户端对 303 + `Set-Cookie` 的暴露（见 design §3.4.5）。
