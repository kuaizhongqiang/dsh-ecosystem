# freeApiPlugin 方案 —— 免费模型 API 的选取、排序与逐 Session 切换

> 状态：已实现（2026-12-08，dsh-free-api v0.1；落地与验收记录见 §10）
> 目标仓：`kuaizhongqiang/dsh-ecosystem` → `dsh-plugins/plugins/free-api-dsh-plugin/`
> 关联 milestone：`freeApiPlugin v0.1`

## 1. 要解决的问题

我们已经有两把能白嫖的钥匙：**OpenCode**（$10 余额 + 12 个免费档模型）和 **OpenRouter**（11 个 `:free` 模型）。
但它们散落在不同厂商、不同限流、不同质量上，"哪只该用、用完怎么切回来"目前全靠人肉判断。

本插件要做的事：**在一个开关下，把指定 session 的模型切到当前最优的免费 API；关掉就切回原模型。**

三条硬约束：

1. **免费优先**，付费只作为显式兜底（默认永不触发）。
2. **不能污染既有 session 的日志语义**——切换必须走 DSH 既有的模型选择机制，不引入新事件类型。
3. **默认关闭**。免费档限流严重，不能让用户不知不觉掉进一个 429 循环。

## 2. 既有思路调研（GitHub 现有仓库）

| 仓库 | 关键做法 | 我们取什么 |
|---|---|---|
| `jtig37/free-llm-api-resources` ★225 | 显式声明"**排除任何逆向/非官方**"的服务；表格按 provider → provider 限额 → 模型 → 模型限额 | **合法性红线**与"免费≠无限"的表达结构 |
| `itongxiaojun/dsh-openrouter-free-models` | DSH 插件：筛 `:free` → **实测 TTFT / tok/s** → 写进 DSH 模型列表，名字带速度，**最快在前**；承认 429 与速度抖动 | 实测信号（TTFT/tok-s）、写入前备份/回滚、并发探测会吃 429 的经验值 |
| `smoochy/openrouter-model-list` | 评分公式 `(0.6*uptime + 0.3*latency_norm + 0.1*capability_norm) * own_uptime`；`min_param_b` 从模型 id 解析（`qwen3-32b`→32）；结构化输出/上下文档位过滤；30 天探测历史作 malus | **评分公式的骨架**、参数量从 id 解析、自有健康历史做乘子 |
| `danseb93/filter-free-models-for-open-router` | 不只读目录，**真调一次**才算"可用" | 健康探测是准入的一部分，不只看元数据 |
| `Krushnaapatil/free-llm-api-resources` ★23 | 按 provider 分类整理试用额度 | 数据源清单的收口方式 |

**它们共同的短板**：都是"把免费模型塞进全局模型列表"，没有 **per-session 切换**——
用户无法"这个会话白嫖、那个会话用正价模型"。这正是本插件的差异点。

## 3. 数据源实测（2026-12-08）

| 源 | 免费模型数 | 外部 API 可用性 | 结论 |
|---|---|---|---|
| OpenRouter | 11 个 `:free`（另有 15 个零价） | ✅ 实测 `nvidia/nemotron-3.5-lightning:free` 返回 200；`gemma-4-31b-it:free` 返回 429（上游限流） | **主力数据源** |
| OpenCode | 12 个 `opencode/*-free` | ❌ 直连 API 一律 `429 FreeUsageLimitError`；**只有 opencode CLI 内部能白嫖** | 插件不可直接用；列为 Phase 2（本地 CLI 桥） |
| OpenCode 付费 `deepseek-v4.1-flash` | — | ✅ $0.12/$0.48 per M | 仅作显式兜底，默认不选 |

> 关键结论：**OpenCode 的免费档对 DSH 插件是不可见的**（官方限定只在客户端内）。
> 所以插件的免费池以 OpenRouter 为主，OpenCode 只能作为"CLI 代理"模式的后续阶段。

11 个 OpenRouter 免费模型**全部声明支持 `tools`**，所以都能直接用于 agent 工具调用。

## 4. 排序算法：四层字典序 + 实测同层

需求给的优先级是「免费 → 优秀公司 → 非量化 → 权重量大在前」，这与 smoochy 那种"加权求和一个总分"不同：
**优先级是字典序的，不能互相补偿**（一家平庸公司的 550B 量化模型，不该压过 NVIDIA 原生 550B）。
所以采用**分层（tier）字典序**，每层内部再排序：

```
准入（硬门槛，不满足直接丢弃）
  G0 合法：官方/一线云厂商的公开免费额度；排除逆向、共享号、非官方网关
  G1 免费：pricing.prompt == 0 且 pricing.completion == 0（或文档明确的免费档）
  G2 能用：模态 text→text、支持 tools、context ≥ 32k、max_output ≥ 4k（可配）

排序（字典序，前一层相同才看下一层）
  T1 厂商分级：1 一线（Google/OpenAI/Anthropic/NVIDIA/Meta/Mistral/DeepSeek/Alibaba-Qwen/Moonshot/MiniMax/z.ai）
               2 有实力的中小厂（Liquid、Cohere、Amazon…）
               3 不明身份/白牌（particle-ai、scaledown、recursive 等）
  T2 量化：1 原生或未标注 > 2 FP8 > 3 AWQ/GPTQ/INT4/INT8（量化掉精度，排后）
  T3 参数量：从 id/name 解析总参数（`nemotron-3-ultra-550b-a55b` → 550B），**大的在前**；解析不出的排在本层末尾
  T4 实测：uptime（7 日成功率）→ TTFT p50 → tok/s（都是同层平手时才算数）
```

用 2026-12-08 的真实目录跑一遍，结果（与直觉一致）：

| 名次 | 模型 | 厂商层 | 参数量 | 备注 |
|---|---|---|---|---|
| 1 | `nvidia/nemotron-3-ultra-550b-a55b:free` | 1 | 550B | 一线 + 最大权重 |
| 2 | `google/gemma-4-31b-it:free` | 1 | 31B | |
| 3 | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | 1 | 30B | |
| 4 | `google/gemma-4-26b-a4b-it:free` | 1 | 26B | |
| 5–6 | `nvidia/nemotron-3.5-lightning:free` / `-super-vl:free` | 1 | 未知 | 参数解析不出，排在本层末尾 |
| 7 | `liquid/lfm-3-1.7b:free` | 2 | 1.7B | |
| 8–11 | `particle-ai`、`scaledown`、`recursive*` | 3 | 未知 | 白牌殿后 |

**为什么要"参数量"这一层**：在免费池里，参数规模是最稳的质量代理（比厂商自报的 benchmark 可靠），
且 smoochy 的 `min_param_b` 已经证明从 id 解析可行；解析不出来就**不猜**，排到本层末尾而不是给个假值。

**为什么要"非量化"这一层**：同一个 550B，FP8 与 INT4 的实际质量差异远大于参数差；
用户明确要求非量化优先，这与"省钱"无关，是"白嫖也要白嫖得不亏"。

## 5. 逐 Session 切换机制（已核实源码）

DSH 已经有完整的会话级模型选择，不需要新事件类型：

| 环节 | 事实（源码位置） |
|---|---|
| 会话级选择是持久投影 | `packages/core/agent/src/model-selection.ts`：`modelSelectionProjectionDefinition`，`apply` 认 `model/selection` 事件，`stateVersion: 3` |
| 选择入口 | `agent.model.select({provider, model, reasoningEffort?})` → `session.append('model/selection', …)` |
| 事件类型已登记 | `packages/core/session/src/known-event-types.ts` 含 `model/selection` |
| 拿到"指定 session"的 agent | `ctx.agents.get(sessionId)`（`packages/core/agent/src/index.ts` 的 `AgentRegistry`） |
| 现有先例 | `packages/api/session-controller/src/commands.ts`（/model 命令）、`packages/subagent/subagent/src/manager.ts`（子代理选模型）、`packages/experimental/claude-code-mods/src/index.ts`（按 sessionId 取 agent） |

所以插件的切换动作是三步：

```ts
const agent = ctx.agents.get(sessionId)            // 仅 live session；不在库里的要报"会话未运行"
if (!agent) throw new Error('session not live')
agent.model.select({ provider: 'openrouter', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' })
```

**必须同时满足的前提**：目标 provider 已在本 profile 的 `llm-pi-ai` 里注册。
插件启动时自检 `llm.listProviders()`，缺 `openrouter` 路由就降级为"只读建议"，并提示用户装/配 provider。

**第二个前提（实现时实测补）**：该模型还要在 provider 自己的模型目录里（pi-ai catalog 或
`llm-pi-ai` provider 的 `models` 声明），否则模型切换的上下文压缩会在请求前失败
（`MODEL_SWITCH_COMPACTION_FAILED`）。`free_api_switch` 会先调 `llm.isModelInCatalog()`
跳过目录外的模型；显式 `modelId` 目录外则报可读错误。白牌模型（`liquid/lfm-3` 以后几只）
当前不在 pi-ai 内置目录里，需要在 provider config 里补 `models[].contextWindow/maxTokens`。

**回滚**：切换前把 `agent.model.current()` 的 provider/model 记到插件自己的配置文档里（不入 session 日志），
`off` 时切回。若原模型也被用户改过，则以"当前选择"为准不覆盖。

## 6. 插件形态

按 `dsh-plugins/docs/PLUGIN-SPEC.md` 的准入三问：独立凭证（OPENROUTER_API_KEY）✅、独立外部系统 ❌、工具数 ≥8 ❌
→ 本应并入既有层。但既有各层（感知/生成/账户/域工具/桥接/记忆）都不同域，
故按"域独立例外"立包，域不变量写成：**"会话的模型选择可以随免费的可得性而变，且永远可回到用户本来的选择"**。

```
dsh-plugins/plugins/free-api-dsh-plugin/
  install.ps1                 # -Only 子集 / -Uninstall，幂等
  README.md                   # 工具表 / 凭证 / 排序说明 / 回滚
  .env.example                # OPENROUTER_API_KEY、可选 OPENCODE_* 占位
  plugins/free-api/
    index.js                  # Host 载荷：数据源 + 排序 + 切换 + 探测
    package.json
```

**工具（5 个）**

| 工具 | 作用 |
|---|---|
| `free_api_list` | 列出当前免费池与排名（可 `probe=false` 只看元数据，零成本） |
| `free_api_switch` | 给指定 session 切到排名第 N / 指定 id 的免费模型，返回切换前后选择 |
| `free_api_status` | 指定 session 当前是否为免费模式、用的是哪只、剩余可用备选 |
| `free_api_probe` | 真实调一次（默认 8 个、并发 2）刷新 uptime/TTFT，写探测历史 |
| `free_api_off` | 切回原模型并清除该 session 的免费标记 |

**配置（cordis.patch.yml 里的 Config）**：`enabled`（默认 false）、`sources`、`policy`（四层阈值）、
`probeConcurrency`（默认 2，429 就降）、`fallbackChain`（默认开，最多 3 次）、`neverPaid`（默认 true）。

## 7. 降级与安全

1. **429 自动降级**：`llm/stream` 监听失败一次 → 按排名取下一个免费模型 → `agent.model.select()` →
   同一请求重试一次；**已经向用户流式输出过内容时不重试**（避免拼接两段回答），把原失败交还。
   连续 3 次全失败就自动 `free_api_off` 并留下可读原因，绝不停在坏模型上。
   模型切换压缩在请求前失败（`MODEL_SWITCH_COMPACTION_FAILED`）走 `agent/error` 兜底：
   切下一只免费模型，让下一次对话继续可用。
2. **健康门槛**：7 日成功率 < 80% 的模型不进主选，只进备选链。
3. **绝不动付费**：`neverPaid: true` 时，排名里出现付费模型直接丢弃，不提示、不兜底。
4. **可回滚**：切换前快照；`free_api_off` 与插件卸载都能还原。
5. **探测有成本边界**：探测只打免费模型；每轮上限 8 次、并发 ≤2，结果缓存 6h。

## 8. 里程碑与交付

| 阶段 | 内容 | 验收 |
|---|---|---|
| M1 数据层 | 源适配器（OpenRouter 目录 → 免费池）、准入 G0–G2、id 参数解析 | `free_api_list` 能给出与 §4 表一致的排序 |
| M2 切换层 | `free_api_switch/status/off`，`ctx.agents.get` + `agent.model.select` | 对一个真实 session 切换并回滚，`session/turn` 正常 |
| M3 探测层 | `free_api_probe`、uptime/TTFT 历史、T4 排序接入 | 探测 8 只不超预算、429 计入 uptime |
| M4 降级层 | `llm/stream` 失败降级链、`neverPaid`、连续失败自关 | 人为打坏模型 id 能自动切走并报警 |
| M5 交付层 | install.ps1、README、设置页开关、文档 | 在 web profile 装上、开关可用、卸载干净 |

## 9. 未验证 / 风险

- **`neverPaid` 的边界**：OpenRouter 免费档有时会被上游转成付费 provider 兜底，需要实测账单才敢说"绝对零成本"。
- **`ctx.agents.get` 的可见范围**：仅 live session。未运行的会话要切模型，得先唤起（本设计明确不支持，避免悄悄拉起会话）。
- **探测的 429**：itongxiaojun 的实测是并发 4 时 20 只里 7 只 429；我们要压到并发 2 并接受"探测失败≠不可用"。
- **OpenCode 免费档**：DSH 插件侧不可用，只能做 Phase 2 的 CLI 桥；本 milestone 不做。
- **模型 id 参数解析**：白牌模型（particle-1、toolcall）解析不出参数，会长期停在最后一名，需要人工 allowlist 通道。

## 10. 落地与验收（2026-12-08）

**代码**：`dsh-plugins/plugins/free-api-dsh-plugin/`
（`install.ps1` + `README.md` + `.env.example` + `plugins/free-api/index.js` + 真实目录快照
`fixtures/openrouter-models-2026-12-08.json`），验证脚本 `dsh-plugins/scripts/verify-free-api.mjs`。

**五项验收（真机 / 真实 OpenRouter，2026-12-08）**

| 步骤 | 结果 |
|---|---|
| 免费池 | 真实目录 433 只 → 15 个零价候选 → G0/G2 剔除 `openrouter/free`、`stealth/tinsel-alpha`、两个 `google/lyria-*` → **11 只** |
| 排名 | nemotron-3-ultra-550b → gemma-4-31b → nemotron-nano-30b → gemma-4-26b → NVIDIA 两只未知参数 → liquid → 白牌，与 §4 表一致 |
| 切换 | headless live session：`model/selection` 写入 `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`；下一条 `request/header` 的 `config.provider/model` 同步变化 |
| 回滚 | `free_api_off` 后下一条 `request/header` 恢复 `deepseek-official/deepseek-flash` |
| 降级 | 真机 429：rank 2 `google/gemma-4-31b-it:free` 请求失败 → `free-api-events.jsonl` 记 `fallback` 到 `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` → 下一条 `request/header` 已是 nano；`free_api_switch` 对坏 id 预检跳过（`skipped`），单元测试覆盖连续 3 次自关 |
| 探测 | 真实探测 2 只（1×200、1×429），请求数 ≤ 预算；429 记为 `ok:false`，200 的 `usage.cost=0` |
| 账单 | OpenRouter `/credits` 与 `/key`：`usage_daily=0`、`usage_weekly=0`；本轮真实请求 cost 均为 0 |
| 安装 | pwsh 7 在 Linux 上跑 `install.ps1`：首装、幂等、`-Only` 报错、`-Uninstall`（含设置页 override）与 patch 校验全过 |

`node dsh-plugins/scripts/verify-free-api.mjs`：94 通过 / 0 失败（离线 + 真实 OpenRouter + 安装器）。

**与设计的偏差 / 未完成项**

1. **设置页开关未落地**：本仓插件是 `cordis.patch.yml` 插入的 legacy 行，当前 dsh 0.2.3 的
   Plugins 页只列官方 bundle；`settings.describe` 已能暴露 `tool-free-api` 的完整表单
   （字段均为 volatile），但对 patch-inserted 行的写入被 `config-editor` 拒绝
   （`overridden by a home patch`）。要真正做到「设置页开关」需要一个 `dsh.client` UI bundle，
   属独立包装/发布工作。**v0.1 的开关仍是 profile patch 的 `config.enabled`（默认 false）**，
   PR 中如实标注该验收项未过。
2. **白牌模型需 provider 目录声明**：见 §5 的第二个前提；插件已做预检与可读报错。
3. **OpenCode 免费档**：沿用 §3 结论，Phase 2 不做。
