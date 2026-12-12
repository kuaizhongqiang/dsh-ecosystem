# HarmonyOS 直连 dsh 壳方案 —— 审查意见（第三轮稿）

> 审查对象：`docs/HARMONY-DIRECT-DESIGN.md`（2026-12-12 第三轮审查稿）
> 审查日期：2026-12-12
> 审查方式：通读方案全文；交叉核对 `deepseek-harness` 子模块 18 处引用（只读）；核对已落地的 `dsh-harmony-app/`、`dsh-harmony-plugin/` 骨架、根级 DevEco 工程元数据、根 `.gitignore`、`dsh-launcher/ecosystem.json`、`docs/WORKLOG.md`。
> 结论口径：问题按「P0 必须修正 / P1 应修正（设计空白）/ P2 小瑕疵」分级。

## 总体结论

方案方向正确、事实基线扎实：18 处 `deepseek-harness` 引用经逐行核对**均无结论性错误**，认证/WSS/插件边界判断与子模块事实一致；「持久单槽位 + 直连 dsh 自带 `/api` 与 `/api/remote.mux` + 插件只做业务状态」的架构是自洽的。

但存在 **1 个会阻塞发布接入的缺口（P0-1）**、**1 处文档状态与事实矛盾（P0-2）**，以及若干设计空白与表述瑕疵，建议本轮修订后再进入实施。

---

## P0 必须修正

### P0-1 插件发布接入缺少「安装器」这一环，`ecosystem.json` 钉不上去

- **位置**：§6.2 目录结构（`dsh-harmony-plugin/` 文件清单）、§8.2 第 1 条（「先提交插件内容取 sha，再把 `dsh-launcher/ecosystem.json` 的 commit/sha 钉到该提交」）、§9 P4。
- **问题**：`dsh-launcher pull` 的硬约定是「**包目录下必须有 `install.ps1`，且清单声明其 sha256**」（见 `dsh-weixin/install.ps1` 头部注释，以及 `ecosystem.json` 中每个 package 的 `sha256.install.ps1` 字段）。`dsh-harmony-plugin` 与 `dsh-weixin` 同为 Cordis bundle，但当前骨架**只有 `cordis.patch.yml` + `index.mjs` + `bin/` + `src/`，没有 `install.ps1` 和 `install/install.mjs`**。文档 §6.2 的文件清单与 §8.2 的发布步骤都未规划这一步。
- **影响**：P4「发布接入」时，`ecosystem.json` 无法为 `dsh-harmony-plugin` 生成 `sha256.install.ps1`，`verify-release.mjs` 的插件清单校验会失败，发布被卡住。
- **建议**：在 §6.2 与 §8.2 明确补充：`dsh-harmony-plugin` 需新增 `install.ps1`（薄包装，找 node 调安装器）+ `install/install.mjs`（幂等：改 profile `package.json` 的 `dependencies` 与 `dsh.profile.bundles`，再 `pnpm/npm install`），参考 `dsh-weixin/install/install.mjs` 的「备份 + 幂等 + 不重启」语义；并将 `install.ps1` 的 sha256 纳入清单。

### P0-2 §0 状态声明与实际落地不一致

- **位置**：第 3 行「本轮只改文档与调研；未改实现代码……未改 `ecosystem.json`、未改发布 CI」。
- **问题**：本轮实际已经落地（`docs/WORKLOG.md` 第 34–52 行与方案 §12 均确认）：根级 DevEco 工程元数据（`oh-package.json5`/`build-profile.json5`/`hvigorfile.ts`/`hvigor/`/`code-linter.json5`/`AppScope/**`）、两个组件目录骨架、`oh-package-lock.json5`、根 `.gitignore` 新增 HarmonyOS 忽略规则。§0 的「只改文档与调研」与实际不符，也与 §12「初始化落地清单」自相矛盾。
- **建议**：把状态块改为「本轮 = 文档/调研 + **工程骨架初始化与依赖拉取**；未实现业务逻辑、未改 CI/清单/三方版本/`deepseek-harness` 子模块」。

---

## P1 应修正（设计空白）

### P1-1 绑定确认的端到端链路没有闭环

- **位置**：§4.1（确认方职责）、§4.4（「首次绑定：App 用 `session/create` 建会话并发送一条绑定确认消息（由插件识别）」）、§6.2（「`session/event` / `agent/*` 事件：只做绑定确认」）。
- **问题**：配对是「App 扫码 → `GET /?token=` 换 cookie → 发绑定确认消息 → 插件校验 `slotId` → 写 `binding.json` → CLI/卡片 `waiting→bound`」。但文档**未定义**：
  1. 绑定确认消息如何携带 `slotId` / `devicePubKey`（消息体结构、走哪个事件/RPC）；
  2. 插件如何从 `session/event` 或 `agent/*` 事件中识别出「这是一条绑定确认」而非普通聊天（判断依据是什么）；
  3. 校验通过后，插件如何把 `binding.json` 写回并让 CLI/卡片状态机迁移到 `bound`。
- **影响**：这是配对机制的核心，实施阶段会因此反复返工。
- **建议**：补一节「绑定确认协议」，定义消息载荷（`slotId`、`devicePubKey`、可选 `name`）、识别标记、校验失败处理（对应 §4.3 `failed`）。

### P1-2 设备身份三件套定义不清

- **位置**：§4.2（`pluginPubKey`）、§4.4（`deviceKey = sha256(slotId + deviceId)`、`devicePubKey`）、§4.5。
- **问题**：出现 `pluginPubKey`、`devicePubKey`、`deviceId`、`deviceKey` 四个概念，但 `deviceId` 的**来源**、`deviceKey` 的**用途**、`devicePubKey` 的**生成/校验方式**、`pluginPubKey` 与 `devicePubKey` 的**关系**均未定义。安全边界（§4.5）只讲了「存什么」，没讲「密钥模型是什么」。
- **建议**：补一段「密钥与身份模型」，明确：`deviceId` 如何生成（首次启动随机 UUID？）、`devicePubKey` 是否用于后续消息签名/端到端校验（还是仅作标识）、`pluginPubKey` 的作用域（仅用于 App 校验二维码来源？是否参与加密？）。

### P1-3 「二维码不过期」与 dsh 侧 launch token TTL 的边界未交代

- **位置**：§4.2（「二维码不过期」）、§4.3 `failed`（「重试当前二维码；二维码不过期」）、§3.4.1（「launch token 分发属于部署侧」）。
- **问题**：二维码的 query 里是 dsh 原生 launch token；「二维码长期有效」实际依赖该 token 长期有效，而 token 的 TTL 由 dsh 部署侧决定、本项目不可控。若 token 过期，同一二维码里的 token 换 cookie 会失败，但文档把「不过期」表述为本项目语义，未交代这一前提失效时的表现（应落到 `failed` 并提示重新出码）。
- **建议**：在 §4.2/§4.3 补一句：「二维码的长期有效以 dsh 侧 launch token 未失效为前提；若 token 失效则按 `failed` 处理，需插件重新出码」。

---

## P2 小瑕疵

### P2-1 两个组件 README 的「轮次」描述不一致

- `dsh-harmony-app/README.md` 第 3 行写「方案**第三轮**审查中」；`dsh-harmony-plugin/README.md` 第 3 行写「方案**第二轮**审查中」。方案正文标题是「第三轮审查稿」。建议统一为第三轮。

### P2-2 §12 的 `.gitignore` 表述 `*.hap|hsp|har` 不是合法 gitignore 语法

- 位置：第 580 行「`.gitignore`（忽略 `oh_modules` / `build` / `.hvigor` / `.cxx` / `.preview` / `*.hap|hsp|har` / 签名材料 / IDE 本地配置）」。
- 竖线 `|` 不是 gitignore 的 glob 分隔符。实际落地的根 `.gitignore` 已正确拆为三行（`*.hap` / `*.hsp` / `*.har`）。建议文档改为分列写法或加注「实际分三行」，避免误导后续照抄。

### P2-3 §3.4 若干引用行号与结论对应存在偏移（结论均正确）

逐行核对结论（18 处均准确），但以下引用行号需要校正，避免后续核验「行号对不上」：

| 引用 | 结论正确 | 偏差 |
|---|---|---|
| `browser-auth.ts:116-149,130-140`（v1 cookie） | 正确 | 「默认 30 天」在 `packages/client/connection/src/index.ts:106-115`；「`$DSH_HOME/.credentials.yaml` 持久化」在 `packages/client/connection/README.md:43`，均不在引用行内 |
| `stream-server.ts:434-444,279-287`（close 码） | 正确 | 1008（非法流请求）在 `stream-server.ts:171`，引用行只覆盖 1001/1011 |
| `stream-server.ts:42,107-127,162-172`（心跳/帧） | 正确 | 「2s Ping」默认值 `2_000` 在 `packages/api/gateway/src/index.ts:147`，`stream-server.ts` 只接收参数 |
| `startup.ts:64-67`（`--host` 校验） | 正确 | 64-67 是 `.option(...)` 描述文本，真正校验在 95-96 |
| `web-server.md:37-44`（wildcard 拒绝） | 正确 | 描述在 37-43，44 行只是 `host: string` 类型行 |

---

## 其它观察（非阻塞）

- **扫码 fragment 的可获取性**：配对核心信息 `slotId`/`pluginPubKey` 都在 URL `#` fragment，依赖鸿蒙扫码组件能返回带 fragment 的原始串。§3.4.5 列了 6 项真机验证，但**未包含「扫码 SDK 能否拿到带 `#fragment` 的完整 URL」**。建议把它补为第 7 项，作为 P0 spike 的首要验证点。
- **`session/*` 方法名**：`session/list`、`session/create`、`session/follow` 等 namespace 在子模块中存在（`packages/api/session-controller` 等）；具体方法名建议在 P2 实施时以子模块最终 API 为准做一次全量核对，不作为本轮阻塞项。

---

## 结论

方案可继续推进，但建议在开工前完成 **P0-1（补插件安装器）、P0-2（修正状态声明）** 两处修订；P1 三项设计空白建议在 P1/P2 里程碑开始前补齐到文档，避免实施期返工。
