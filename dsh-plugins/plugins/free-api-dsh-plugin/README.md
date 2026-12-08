# dsh-free-api —— freeApiPlugin v0.1（免费模型逐 session 切换）

> **域不变量**：会话的模型选择可以随免费模型的可得性而变，且**永远能回到用户本来的选择**。
> 一个开关把指定 live session 切到当前最优的 OpenRouter 免费模型；`free_api_off` 精确回滚。
>
> 方案（口径唯一事实源）：[`dsh-plugins/docs/FREE-API-PLUGIN.md`](../../docs/FREE-API-PLUGIN.md)。
> 规范：[`dsh-plugins/docs/PLUGIN-SPEC.md`](../../docs/PLUGIN-SPEC.md)。

## 为什么单独成包（PLUGIN-SPEC §2 域独立例外）

准入三问（独立凭证 ✅ / 独立外部系统 ❌ / 工具数 ≥8 ❌）本不足以立包，但既有各层
（感知 / 生成 / 账户 / 域工具 / 桥接 / 记忆）都不是「模型路由」域，没有可并入的层，故按域独立例外立包：

1. 独立不变量：见上；
2. 域内已有第 2、3 个候选能力：Phase 2 的 OpenCode CLI 桥、按任务类型选模型、预算感知路由；
3. 破例写在本文，便于后续按 D7 再收敛。

## 工具（5 个）

| 工具 | 作用 | 是否受 `enabled` 限制 |
|---|---|---|
| `free_api_list` | 列出免费池与四层字典序排名（只读、零成本；过期自动重抓，失败保留旧池并标 `stale`） | 否（只读） |
| `free_api_switch` | 把指定 live session 切到排名第 N（默认 1）或指定免费模型 id；返回切换前后选择 | 是 |
| `free_api_status` | 指定 session 是否免费模式、当前/原模型、剩余备选、连续失败与最近降级原因 | 否（只读） |
| `free_api_probe` | 真调免费模型刷新 uptime/TTFT（默认 ≤8 只、并发 ≤2；6h 缓存） | 是 |
| `free_api_off` | 切回切换前原模型并清除免费标记；用户手动改过模型时不覆盖 | **否**（任何时候都能回滚） |

`sessionId` 省略时使用当前工具调用所属 session。未运行的会话会明确报错
（`会话 <id> 未运行：freeApiPlugin 只支持 live session`），**不会偷偷拉起**。

## 安装

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1 -ProfileName desktop
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Only free-api
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
```

- 幂等：载荷覆盖复制；patch 条目按 `tool-free-api` 判重；卸载按节头 + 覆盖项精确剥离。
- 目标 profile 自动解析（`-ProfileName` → `DSH_PROFILE` → 进程祖先链 → 唯一候选 → `web`）。
- 安装后**重启** web 实例，工具才会出现。

### 开关与设置页（当前限制）

`enabled` 默认 `false`。**本仓的插件都是 `cordis.patch.yml` 插入的 legacy 行，当前 dsh 0.2.3 的
Plugins 页只列官方 bundle，不会为这种行生成客户端配置页**，所以 v0.1 的开关是 profile patch 里的
`config.enabled`（安装器写入 `enabled: false`，改成 `true` 后重启即可）：

```yaml
- insert:
    - id: tool-free-api
      name: './plugins/free-api/index.js'
      config:
        enabled: true   # ← 默认 false
```

`settings.describe` 已能读到 `tool-free-api` 的完整表单（字段均为 volatile），但当前 config-editor
拒绝写 patch-inserted 行（`overridden by a home patch`）；「设置页开关」需要一个独立的
`dsh.client` UI bundle，属后续包装工作。详见方案 §10 的未完成项。

### 前置：profile 要有 openrouter 路由

插件只负责「选免费模型 + 切 session」，请求本身仍由 `llm-pi-ai` 的 provider 路由发出。
在目标 profile 的 `llm-pi-ai.providers` 里加一行（示例，具体字段随 dsh 版本）：

```yaml
- id: llm-pi-ai
  config:
    providers:
      openrouter:
        apiKeyEnv: OPENROUTER_API_KEY
        models: []   # 可留空，按 OpenRouter 目录发现
```

没有 `openrouter` 路由时，插件启动打 WARN，`free_api_switch` 报可读错误（只读建议），
`free_api_list` 仍可离线查看缓存/目录。

**模型目录**：目标模型还要在 provider 的模型目录里（pi-ai 内置 catalog，或 `llm-pi-ai` provider 的
`models` 声明）。`free_api_switch` 会先 `llm.isModelInCatalog()` 预检并跳过目录外模型；显式
`modelId` 目录外会报可读错误。白牌免费模型（liquid 之后几只）当前不在内置目录里，需在 provider
config 补 `models[].contextWindow/maxTokens`。

## 凭证

`OPENROUTER_API_KEY`。优先走 credentials seam（`credentials_set` 或 `$DSH_HOME/.credentials.yaml`），
其次读同名环境变量。安装器**只提示、不落盘、不回显**；`.env.example` 只有 key 名。

```sh
# 任选其一
export OPENROUTER_API_KEY=sk-or-...
# 或在 dsh 会话里用 credentials 工具写入 seam
```

## 配置（默认值即方案 §6）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关；默认关闭，免费档限流严重 |
| `neverPaid` | `true` | 付费模型直接丢弃，不提示、不兜底 |
| `minContext` / `minMaxOutput` | `32000` / `4096` | G2 准入阈值 |
| `probeLimit` / `probeConcurrency` | `8` / `2` | 每轮探测请求上限 / 并发上限 |
| `probeTimeoutMs` / `probeCacheMs` | `20000` / `6h` | 单次超时 / 结果缓存 |
| `minUptime` / `minProbeSamples` | `0.8` / `3` | 7 日成功率门槛（样本不足不降级） |
| `fallbackChain` / `maxFallbacksPerStep` | `true` / `1` | 429 降级链 / 同一步骤最多重试次数 |
| `autoOffAfterFailures` | `3` | 连续失败多少次后自动关闭 |
| `vendorTier` | 见下 | 厂商分级覆盖（vendor → 1\|2\|3） |
| `denylist` / `allowlist` | `[]` / `[]` | 人工黑/白名单通道（白牌模型用） |

## 免费判定与准入（#95）

- **免费**：`id` 以 `:free` 结尾 **或** `pricing.prompt == 0 && pricing.completion == 0`（并集）。
- **G0 合法**：排除 OpenRouter 自己的路由 id（`openrouter/*`）与匿名隐身厂商（`stealth/*`），
  再叠加 `denylist`；`allowlist` 非空时只收命中项。白牌厂商（particle-ai / scaledown / recursive…）
  是正式目录条目，保留在 3 级。
- **G1 免费**：`neverPaid: true` 时再确认 prompt/completion 两侧都是 0。
- **G2 能用**：`text → text`（纯文本输出）、声明支持 `tools`、`context_length >= 32k`、
  `max_completion_tokens >= 4k`。

2026-12-08 的真实目录有 433 个模型、15 个零价候选；G0/G2 剔除
`openrouter/free`（路由）、`stealth/tinsel-alpha`（匿名）、两个 `google/lyria-*`（音频输出、无 tools）
后，免费池恰为 **11** 个（见 `fixtures/openrouter-models-2026-12-08.json`）。

## 排序（#96）

四层**字典序**（前一层相同才看下一层，不能互相补偿）：

1. **T1 厂商分级**：1 一线（Google/OpenAI/Anthropic/NVIDIA/Meta/Mistral/DeepSeek/Qwen/Moonshot/MiniMax/z.ai），
   2 有实力的中小厂（Liquid/Cohere/Amazon…），3 白牌/不明；
2. **T2 量化**：1 原生或未标注 → 2 FP8 → 3 AWQ/GPTQ/INT4/INT8；
3. **T3 参数量**：从 `id`/`name` 解析总参数（`nemotron-3-ultra-550b-a55b` → 550B），**大的在前**；
   解析不出**不猜**，排在本层末尾；
4. **T4 实测**：7 日 uptime（高→低）→ TTFT p50（低→高）→ tok/s（高→低）。

相同输入重复跑顺序不变（原始目录序号是最后的稳定 tiebreaker）。
2026-12-08 的结果：`nemotron-3-ultra-550b` → `gemma-4-31b` → `nemotron-nano-30b` → `gemma-4-26b`
→ NVIDIA 未知参数两只 → `liquid/lfm-3-1.7b` → 白牌殿后。

7 日成功率 < `minUptime` 且样本 ≥ `minProbeSamples` 的模型**不进主选**（只进备选链）；
`free_api_switch` 不带 `modelId` 时在 `mainEligible` 里取排名。

## 探测（#98）

- 只打免费池里的模型；每轮**真实请求数 ≤ `probeLimit`（8）**，并发 ≤ `probeConcurrency`（2）。
- 请求体显式 `reasoning: {enabled:false}`，思考型模型不会因「只回 reasoning」被误判；
  200 但内容为空记为存活（`empty: true`）。
- 429/超时/网络错误记录成 `ok:false`，不抛异常、不中断其他模型。
- `{$DSH_HOME}/storages/free-api-probe-history.jsonl` 30 天滚动；每次写入顺带裁剪过期行。
- 6h 内命中缓存不再发请求；`reuseCached:false` 强制重打。

## 降级与自关（#99）

- 只拦截**普通对话**且命中该 session 免费选择的 `llm/stream`；辅助调用不接管。
- 失败以 `finish {reason:{kind:'error'}}` chunk 到达。**尚未向消费方输出任何内容**时，
  换下一个免费模型重试一次（同一步骤最多 1 次）；已经流式输出过内容则不再重试，
  避免把两段回答拼在一起。
- 连续失败达到 `autoOffAfterFailures`（3）→ 自动切回原模型并清除免费标记，
  `free_api_status` 的 `lastAutoOff.reason` 给出可读原因；全程写
  `{$DSH_HOME}/storages/free-api-events.jsonl`，不新增 session 事件类型。
- 每次成功回答清零连续失败计数。

## 回滚语义（#97）

切换前把 `agent.model.current()` 快照到 `{$DSH_HOME}/storages/free-api-state.json`
（插件自己的配置文档，不写 session 日志）：

- 当前模型仍是我们切过去的免费模型 → `off` 精确切回快照；
- 用户手动改过模型 → `off` **不覆盖**新选择，只清除免费标记并说明原因；
- 插件被卸载 → 已切到免费模型的 session 仍是当前模型（插件不写 session 快照之外的持久副作用），
  重装后 `off` 仍可回滚；若状态文件被删除，则视为「没有快照」，`off` 会说明无法回滚。

## 成本边界

- 只对 `pricing.prompt == 0 && pricing.completion == 0` 的模型发起探测；付费模型在 `neverPaid`
  下直接丢弃。
- 探测有硬预算（每轮 ≤8 请求、并发 ≤2、6h 缓存）；`free_api_list`/`status` 不产生模型请求。
- 免费档可能被上游转付费兜底（方案 §9 风险），`free_api_probe` 的结果里带 OpenRouter 返回的
  usage/cost；请以 OpenRouter 用量页为准。

## OpenCode 免费档为何不可用

2026-12-08 实测：OpenCode 的 12 个 `opencode/*-free` 直连 API 一律 `429 FreeUsageLimitError`，
只在 opencode CLI 内部可用；DSH 插件侧拿不到。按方案 §3 列为 **Phase 2（本地 CLI 桥）**，
v0.1 不实现，也不把 OpenCode 伪装成可用数据源。

## 验证

```sh
# 离线单测（真实目录快照 + 排序/准入/参数量/降级选择）+ 可选真实 OpenRouter 拉取/探测
node dsh-plugins/scripts/verify-free-api.mjs
node dsh-plugins/scripts/verify-free-api.mjs --offline   # 不触网
```

`verify-free-api.mjs` 覆盖：免费池恰为 11、G2 剔除项、四层排序逐行、稳定排序、
550B > 120B、FP8/INT 顺序、参数未知不抢第一、`neverPaid`、探测预算/429 记录/并发/缓存/30 天裁剪、
切换/回滚/手动改模型不覆盖/非 live 报错、429 降级与连续 3 次自关、provider 目录预检、
安装器幂等与卸载（有 PowerShell 的机器上自动跑）。2026-12-08 实测 **94 通过 / 0 失败**。
