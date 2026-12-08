/**
 * freeApiPlugin —— 给指定 session 一键切到当前最优免费模型，关掉即回滚。
 *
 * 设计文档：dsh-plugins/docs/FREE-API-PLUGIN.md（排序规则、切换机制、降级策略
 * 都以它为准；本文件不另立口径）。硬约束：
 *
 * - 默认 `enabled: false`；`neverPaid: true` 时付费模型绝不进入候选。
 * - 切换只走 `agent.model.select()`（已有 `model/selection` 投影），不新增
 *   session 事件类型。
 * - 只支持 live session；`ctx.agents.get()` 拿不到就报「会话未运行」，不拉起。
 * - 探测只打免费模型：每轮请求数 ≤ probeLimit（默认 8），并发 ≤ probeConcurrency
 *   （默认 2），6h 内命中缓存不再请求。
 * - 工具输出必须是「无损 JSON」（PLUGIN-SPEC §7）：返回前统一清洗 undefined/NaN。
 *
 * 数据与状态全部落在 `$DSH_HOME/storages/`，不写 session 日志：
 *   free-api-pool.json          最近一次抓取的免费池（含 fetchedAt/catalogVersion）
 *   free-api-probe-history.jsonl 30 天滚动探测历史
 *   free-api-state.json         每个 session 的原模型快照 + 降级计数
 *   free-api-events.jsonl       切换/降级/自关事件（插件自己的日志）
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

export const name = 'tool-free-api'
export const inject = ['tools']
/** package.json 是版本唯一事实源（伞仓约定）。 */
const PKG = JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8'))
export const version = PKG.version

/** 本插件唯一的数据源；未来 OpenCode CLI 桥按方案 §3 属 Phase 2，v0.1 不做。 */
export const DEFAULT_PROVIDER = 'openrouter'
export const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'
export const DEFAULT_API_KEY_ENV = 'OPENROUTER_API_KEY'

/** 准入阈值与探测预算（方案 §4/§7）。 */
export const DEFAULTS = Object.freeze({
  enabled: false,
  baseURL: DEFAULT_BASE_URL,
  apiKeyEnv: DEFAULT_API_KEY_ENV,
  minContext: 32_000,
  minMaxOutput: 4_096,
  probeConcurrency: 2,
  probeLimit: 8,
  probeTimeoutMs: 20_000,
  probeCacheMs: 6 * 60 * 60 * 1000,
  staleAfterMs: 6 * 60 * 60 * 1000,
  historyDays: 30,
  uptimeDays: 7,
  minUptime: 0.8,
  minProbeSamples: 3,
  fallbackChain: true,
  maxFallbacksPerStep: 1,
  autoOffAfterFailures: 3,
  neverPaid: true,
})

/** 一线 / 有实力的厂商（方案 §4 T1）。未列出的厂商按 3 级（白牌殿后）。 */
export const DEFAULT_VENDOR_TIER = Object.freeze({
  google: 1,
  openai: 1,
  anthropic: 1,
  nvidia: 1,
  meta: 1,
  'meta-llama': 1,
  mistralai: 1,
  mistral: 1,
  deepseek: 1,
  qwen: 1,
  alibaba: 1,
  moonshotai: 1,
  moonshot: 1,
  minimax: 1,
  'z-ai': 1,
  zai: 1,
  liquid: 2,
  cohere: 2,
  amazon: 2,
  microsoft: 2,
  ai21: 2,
  inception: 2,
})

/** G0：匿名/隐身厂商与 OpenRouter 自己的路由 id 不算「官方公开免费档」。 */
const LEGAL_DENY = Object.freeze(['openrouter', 'stealth'])

/** 量化档位：原生/未标注 1 < FP8 2 < INT/AWQ/GPTQ 3（方案 §4 T2）。 */
const QUANT_PATTERNS = Object.freeze([
  { tier: 3, re: /(?:^|[^a-z0-9])(?:int4|int8|q4(?:_k_m)?|q8|awq|gptq|gguf|bnb|4bit|8bit)(?:[^a-z0-9]|$)/i },
  { tier: 2, re: /(?:^|[^a-z0-9])(?:fp8|fp16|bf16|fp4)(?:[^a-z0-9]|$)/i },
])

export const Config = z.object({
  /** 总开关；默认关闭（免费档限流严重，不能让用户无感知掉进 429 循环）。volatile → 设置页/设置文档可热改。 */
  enabled: z.boolean().default(DEFAULTS.enabled).volatile(),
  /** OpenRouter API 根（一般不用改）。 */
  baseURL: z.string().default(DEFAULTS.baseURL),
  /** 凭证 seam 引用名。 */
  apiKeyEnv: z.string().default(DEFAULTS.apiKeyEnv),
  /** 准入：最小上下文。 */
  minContext: z.natural().default(DEFAULTS.minContext),
  /** 准入：最小最大输出。 */
  minMaxOutput: z.natural().default(DEFAULTS.minMaxOutput),
  /** 探测并发上限（方案要求 ≤2）。 */
  probeConcurrency: z.natural().default(DEFAULTS.probeConcurrency),
  /** 每轮探测请求上限（方案要求 ≤8）。 */
  probeLimit: z.natural().default(DEFAULTS.probeLimit),
  /** 单次探测超时。 */
  probeTimeoutMs: z.natural().default(DEFAULTS.probeTimeoutMs),
  /** 探测结果缓存时长；`reuseCached` 可绕开。 */
  probeCacheMs: z.natural().default(DEFAULTS.probeCacheMs),
  /** 目录超过这个时长未刷新即标记 stale。 */
  staleAfterMs: z.natural().default(DEFAULTS.staleAfterMs),
  /** 探测历史保留天数。 */
  historyDays: z.natural().default(DEFAULTS.historyDays),
  /** 计算 uptime 的滚动窗口。 */
  uptimeDays: z.natural().default(DEFAULTS.uptimeDays),
  /** 7 日成功率低于该值的模型只进备选链。 */
  minUptime: z.number().default(DEFAULTS.minUptime),
  /** 少于这个探测样本数时不因 uptime 被降级（避免新模型被一次 429 打死）。 */
  minProbeSamples: z.natural().default(DEFAULTS.minProbeSamples),
  /** 是否启用 429 自动降级链。 */
  fallbackChain: z.boolean().default(DEFAULTS.fallbackChain),
  /** 同一步骤内最多重试次数（方案 §7：1 次）。 */
  maxFallbacksPerStep: z.natural().default(DEFAULTS.maxFallbacksPerStep),
  /** 连续失败多少次后自动关闭（方案 §7：3 次）。 */
  autoOffAfterFailures: z.natural().default(DEFAULTS.autoOffAfterFailures),
  /** true：付费模型直接丢弃，不提示、不兜底。 */
  neverPaid: z.boolean().default(DEFAULTS.neverPaid),
  /** 厂商分级覆盖：vendor -> 1|2|3。 */
  vendorTier: z.dict(z.natural()).default({}),
  /** 模型/厂商黑名单；`foo/` 形式按前缀匹配。 */
  denylist: z.array(z.string()).default([]),
  /** 非空时只接纳命中的模型/厂商（白牌人工 allowlist 通道）。 */
  allowlist: z.array(z.string()).default([]),
})

/** 清理外部输入：只保留可序列化、有限的值（PLUGIN-SPEC §7 的 jsonSafe）。 */
export function jsonSafe(value) {
  if (value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(item => jsonSafe(item))
  if (typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) {
      if (value[key] === undefined) continue
      out[key] = jsonSafe(value[key])
    }
    return out
  }
  return null
}

/** schemastery 的 volatile 字段在 apply 里是 `{ get() }` 包装；取回实际值。 */
export function unwrapVolatile(value) {
  if (value === null || typeof value !== 'object' || typeof value.get !== 'function') return value
  try {
    return value.get()
  } catch {
    return undefined
  }
}

/** 合并默认值，允许 profile 只覆盖少数字段。 */
export function normalizeConfig(raw) {
  const input = Object.fromEntries(Object.entries(raw ?? {}).map(([key, value]) => [key, unwrapVolatile(value)]))
  const config = { ...DEFAULTS, ...input }
  config.vendorTier = { ...DEFAULT_VENDOR_TIER, ...(input.vendorTier ?? {}) }
  config.denylist = Array.isArray(config.denylist) ? config.denylist.filter(item => typeof item === 'string') : []
  config.allowlist = Array.isArray(config.allowlist) ? config.allowlist.filter(item => typeof item === 'string') : []
  // 硬上限来自方案 §7：并发 ≤2、每轮 ≤8；配置只能调低，不能突破安全边界。
  if (!Number.isFinite(config.probeConcurrency) || config.probeConcurrency < 1) config.probeConcurrency = 1
  config.probeConcurrency = Math.min(2, Math.trunc(config.probeConcurrency))
  if (!Number.isFinite(config.probeLimit) || config.probeLimit < 1) config.probeLimit = 1
  config.probeLimit = Math.min(8, Math.trunc(config.probeLimit))
  return config
}

// ---------------------------------------------------------------------------
// 数据层（#95）：OpenRouter 免费池 + 准入 G0–G2
// ---------------------------------------------------------------------------

/** `id` 以 `:free` 结尾，或 prompt/completion 明码标价 0 —— 两者取并集。 */
export function isFreeModel(model) {
  if (typeof model?.id !== 'string') return false
  if (model.id.endsWith(':free')) return true
  return isZeroPrice(model.pricing)
}

export function isZeroPrice(pricing) {
  return pricing !== null && typeof pricing === 'object'
    && Number(pricing.prompt) === 0
    && Number(pricing.completion) === 0
}

/** OpenRouter id 的第一段是厂商；`~recursive` 这类别名去掉前缀波浪号。 */
export function vendorOf(id) {
  if (typeof id !== 'string') return 'unknown'
  const first = id.split('/')[0] ?? 'unknown'
  return first.replace(/^~+/, '').toLowerCase()
}

/** 量化档位（1 原生/未标注，2 FP8，3 INT/AWQ/GPTQ/…）。 */
export function quantizationOf(model) {
  const text = `${model?.id ?? ''} ${model?.name ?? ''}`
  for (const { tier, re } of QUANT_PATTERNS) {
    if (re.test(text)) return tier
  }
  return 1
}

/**
 * 从 id/name 解析总参数量（单位 B）。只认带 `b` 的显式数字，解析不出返回 null
 * —— 不猜（方案 §4：「解析不出来就不猜，排到本层末尾」）。
 * 先剔除 `a55b` 这类 active-params 片段，再取最大数字（550b-a55b → 550）。
 */
export function parseParamsB(model) {
  const text = `${model?.id ?? ''} ${model?.name ?? ''}`
    .toLowerCase()
    .replace(/a\d+(?:\.\d+)?b/g, ' ')
  let best = null
  for (const match of text.matchAll(/(?:^|[^a-z0-9])(\d+(?:\.\d+)?)\s*b(?:[^a-z0-9]|$)/g)) {
    const value = Number(match[1])
    if (Number.isFinite(value) && (best === null || value > best)) best = value
  }
  return best
}

function matchesPattern(haystack, pattern) {
  if (pattern.length === 0) return false
  if (pattern.endsWith('/')) return haystack === pattern.slice(0, -1) || haystack.startsWith(pattern)
  return haystack === pattern || haystack.startsWith(`${pattern}/`)
}

/**
 * 准入 G0–G2。返回 `{ ok, reason }`；reason 只用于调试/测试，不进入模型排名。
 */
export function qualifyModel(model, config) {
  const vendor = vendorOf(model?.id)
  const id = model?.id ?? ''

  // G0 合法：排除路由 id / 隐身厂商 / 显式黑名单；allowlist 非空时只收命中项。
  if (LEGAL_DENY.includes(vendor)) return { ok: false, reason: `G0 illegal/route vendor: ${vendor}` }
  if (config.denylist.some(pattern => matchesPattern(id, pattern) || matchesPattern(vendor, pattern))) {
    return { ok: false, reason: `G0 denylisted: ${id}` }
  }
  if (config.allowlist.length > 0
    && !config.allowlist.some(pattern => matchesPattern(id, pattern) || matchesPattern(vendor, pattern))) {
    return { ok: false, reason: `G0 not in allowlist: ${id}` }
  }

  // G1 免费：id:free 或明码 0；neverPaid 时再确认两个方向都是 0。
  if (!isFreeModel(model)) return { ok: false, reason: `G1 not free: ${id}` }
  if (config.neverPaid && !isZeroPrice(model.pricing)) return { ok: false, reason: `G1 neverPaid rejected: ${id}` }

  // G2 能用：纯文本、支持 tools、上下文/输出够大。
  const input = Array.isArray(model.architecture?.input_modalities) ? model.architecture.input_modalities : []
  const output = Array.isArray(model.architecture?.output_modalities) ? model.architecture.output_modalities : []
  if (!input.includes('text')) return { ok: false, reason: `G2 text input required: ${id}` }
  if (output.length !== 1 || output[0] !== 'text') return { ok: false, reason: `G2 text-only output required: ${id}` }
  if (!Array.isArray(model.supported_parameters) || !model.supported_parameters.includes('tools')) {
    return { ok: false, reason: `G2 tools required: ${id}` }
  }
  if (!Number.isFinite(Number(model.context_length)) || Number(model.context_length) < config.minContext) {
    return { ok: false, reason: `G2 context < ${config.minContext}: ${id}` }
  }
  const maxOutput = Number(model.top_provider?.max_completion_tokens)
  if (!Number.isFinite(maxOutput) || maxOutput < config.minMaxOutput) {
    return { ok: false, reason: `G2 max_output < ${config.minMaxOutput}: ${id}` }
  }
  return { ok: true, reason: '' }
}

/** 把目录条目归一成插件内部模型；只保留排序/切换需要的字段。 */
export function normalizeModel(model) {
  return {
    id: model.id,
    name: typeof model.name === 'string' ? model.name : model.id,
    provider: DEFAULT_PROVIDER,
    vendor: vendorOf(model.id),
    contextLength: Number(model.context_length),
    maxOutput: Number(model.top_provider?.max_completion_tokens),
    pricing: { prompt: Number(model.pricing?.prompt), completion: Number(model.pricing?.completion) },
    vendorTier: 3,
    quantTier: quantizationOf(model),
    paramsB: parseParamsB(model),
  }
}

/**
 * 从 OpenRouter `/models` 目录构建免费池。返回归一模型与每个被剔除项的原因，
 * 便于 `free_api_probe`/验收脚本解释「为什么不是 15 个」。
 */
export function buildPool(catalog, config) {
  const models = Array.isArray(catalog?.data) ? catalog.data : []
  const admitted = []
  const rejected = []
  for (const model of models) {
    if (typeof model?.id !== 'string') continue
    const verdict = qualifyModel(model, config)
    if (!verdict.ok) {
      if (isFreeModel(model)) rejected.push({ id: model.id, reason: verdict.reason })
      continue
    }
    const normalized = normalizeModel(model)
    normalized.vendorTier = Number(config.vendorTier[normalized.vendor] ?? DEFAULT_VENDOR_TIER[normalized.vendor] ?? 3)
    admitted.push(normalized)
  }
  const ids = admitted.map(model => model.id).sort()
  return {
    models: admitted,
    rejected,
    catalogVersion: createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 16),
    catalogSize: models.length,
  }
}

// ---------------------------------------------------------------------------
// 排序层（#96）：四层字典序
// ---------------------------------------------------------------------------

/**
 * 聚合每个模型的 7 日探测指标。没有足够样本时返回 null 指标，让同层排序退回
 * 目录顺序（T4 只在同层平手时才有话语权）。
 */
export function aggregateProbes(records, now = Date.now(), config = normalizeConfig()) {
  const windowMs = config.uptimeDays * 24 * 60 * 60 * 1000
  const byModel = new Map()
  for (const record of Array.isArray(records) ? records : []) {
    if (typeof record?.modelId !== 'string' || !Number.isFinite(Number(record.ts))) continue
    if (now - Number(record.ts) > windowMs) continue
    const bucket = byModel.get(record.modelId) ?? { attempts: 0, okCount: 0, ttft: [], tps: [] }
    bucket.attempts += 1
    if (record.ok === true) {
      bucket.okCount += 1
      if (Number.isFinite(Number(record.ttft_ms))) bucket.ttft.push(Number(record.ttft_ms))
      if (Number.isFinite(Number(record.tps))) bucket.tps.push(Number(record.tps))
    }
    byModel.set(record.modelId, bucket)
  }
  const stats = new Map()
  for (const [modelId, bucket] of byModel) {
    const median = (values) => {
      if (values.length === 0) return null
      const sorted = [...values].sort((a, b) => a - b)
      const middle = Math.floor(sorted.length / 2)
      return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
    }
    stats.set(modelId, {
      attempts: bucket.attempts,
      ok: bucket.okCount,
      uptime: bucket.attempts === 0 ? null : bucket.okCount / bucket.attempts,
      ttftMs: median(bucket.ttft),
      tps: median(bucket.tps),
    })
  }
  return stats
}

function compareEntries(left, right) {
  if (left.vendorTier !== right.vendorTier) return left.vendorTier - right.vendorTier
  if (left.quantTier !== right.quantTier) return left.quantTier - right.quantTier
  if (left.paramsB === null && right.paramsB !== null) return 1
  if (left.paramsB !== null && right.paramsB === null) return -1
  if (left.paramsB !== null && right.paramsB !== null && left.paramsB !== right.paramsB) {
    return right.paramsB - left.paramsB
  }
  const leftUptime = left.stats?.uptime ?? 1
  const rightUptime = right.stats?.uptime ?? 1
  if (leftUptime !== rightUptime) return rightUptime - leftUptime
  const leftTtft = left.stats?.ttftMs ?? Number.POSITIVE_INFINITY
  const rightTtft = right.stats?.ttftMs ?? Number.POSITIVE_INFINITY
  if (leftTtft !== rightTtft) return leftTtft < rightTtft ? -1 : 1
  const leftTps = left.stats?.tps ?? 0
  const rightTps = right.stats?.tps ?? 0
  if (leftTps !== rightTps) return rightTps - leftTps
  return left.index - right.index
}

/**
 * 稳定字典序：厂商层 → 量化 → 参数量（大在前，未知殿后）→ 7 日实测。
 * `mainEligible` 标出「7 日成功率达标或样本不足」的模型；低于门槛的只进备选链。
 */
export function rankPool(models, config = normalizeConfig(), records = [], now = Date.now()) {
  const stats = aggregateProbes(records, now, config)
  const entries = models.map((model, index) => {
    const measured = stats.get(model.id) ?? null
    const enoughSamples = measured !== null && measured.attempts >= config.minProbeSamples
    const mainEligible = !enoughSamples || (measured.uptime ?? 1) >= config.minUptime
    return { ...model, index, stats: measured, mainEligible }
  })
  entries.sort(compareEntries)
  return entries.map((entry, index) => ({
    ...entry,
    rank: index + 1,
    stats: entry.stats === null
      ? { attempts: 0, ok: 0, uptime: null, ttftMs: null, tps: null }
      : entry.stats,
  }))
}

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------

export function homeDir() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

export function storagePaths(home = homeDir()) {
  const dir = join(home, 'storages')
  return {
    dir,
    pool: join(dir, 'free-api-pool.json'),
    probeHistory: join(dir, 'free-api-probe-history.jsonl'),
    state: join(dir, 'free-api-state.json'),
    events: join(dir, 'free-api-events.jsonl'),
  }
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, JSON.stringify(value), 'utf8')
  await rename(tmp, file)
}

async function appendJsonLine(file, value) {
  await mkdir(dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify(jsonSafe(value))}\n`, 'utf8')
}

export async function loadPool(paths) {
  return readJson(paths.pool, null)
}

export async function savePool(paths, catalog, config) {
  const built = buildPool(catalog, config)
  const document = {
    fetchedAt: new Date().toISOString(),
    catalogVersion: built.catalogVersion,
    catalogSize: built.catalogSize,
    models: built.models,
    rejected: built.rejected,
  }
  await writeJsonAtomic(paths.pool, document)
  return document
}

// ---------------------------------------------------------------------------
// 凭证 / 目录抓取
// ---------------------------------------------------------------------------

async function resolveApiKey(ctx, config) {
  try {
    const ref = credentialRef(config.apiKeyEnv)
    const credentials = ctx.get?.('credentials')
    const hit = credentials !== undefined ? (await credentials.resolve(ref))?.value : undefined
    if (typeof hit === 'string' && hit.length > 0) return hit
  } catch {
    // 凭证 seam 不可用或解析失败时退回环境变量。
  }
  const env = process.env[config.apiKeyEnv]
  return typeof env === 'string' && env.length > 0 ? env : null
}

/** 拉 OpenRouter 目录；失败抛可读错误，不返回空数组冒充「今天没有免费模型」。 */
export async function fetchCatalog(config, apiKey, fetchImpl = fetch) {
  let response
  try {
    response = await fetchImpl(`${config.baseURL.replace(/\/+$/, '')}/models`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
    })
  } catch (error) {
    throw new Error(`free_api_list: 无法连接 OpenRouter (${config.baseURL}): ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`free_api_list: OpenRouter /models 返回 ${response.status}${body.length === 0 ? '' : `: ${body.slice(0, 200)}`}`)
  }
  const parsed = await response.json().catch(() => null)
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.data)) {
    throw new Error('free_api_list: OpenRouter /models 返回格式意外（缺少 data 数组）')
  }
  return parsed
}

/**
 * 读取可用池：优先复用未过期的缓存，过期才重新抓取；抓取失败时保留上一份池子
 * 并标记 stale（issue #95 验收）。
 */
export async function ensurePool(ctx, config, paths, { refresh = false, fetchImpl = fetch } = {}) {
  const cached = await loadPool(paths)
  const age = cached === null ? Number.POSITIVE_INFINITY : Date.now() - Date.parse(cached.fetchedAt)
  if (!refresh && cached !== null && Number.isFinite(age) && age <= config.staleAfterMs) {
    return { pool: cached, stale: false, error: null }
  }
  if (refresh || cached === null || age > config.staleAfterMs) {
    const apiKey = await resolveApiKey(ctx, config)
    if (apiKey === null) {
      if (cached !== null) return { pool: cached, stale: true, error: `未配置 ${config.apiKeyEnv}，使用缓存池（${cached.fetchedAt}）` }
      throw new Error(`free_api_list: 未配置 ${config.apiKeyEnv}；请通过 credentials seam 或环境变量提供 OpenRouter key`)
    }
    try {
      const catalog = await fetchCatalog(config, apiKey, fetchImpl)
      const saved = await savePool(paths, catalog, config)
      return { pool: saved, stale: false, error: null }
    } catch (error) {
      if (cached !== null) {
        return { pool: cached, stale: true, error: error instanceof Error ? error.message : String(error) }
      }
      throw error
    }
  }
  return { pool: cached, stale: false, error: null }
}

// ---------------------------------------------------------------------------
// 探测层（#98）
// ---------------------------------------------------------------------------

/** 读取 30 天滚动历史；坏行静默跳过（文件是插件自己的，不让一行坏数据拖垮工具）。 */
export async function readProbeHistory(paths, config = normalizeConfig(), now = Date.now()) {
  let text = ''
  try {
    text = await readFile(paths.probeHistory, 'utf8')
  } catch {
    return []
  }
  const cutoff = now - config.historyDays * 24 * 60 * 60 * 1000
  const records = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    try {
      const record = JSON.parse(line)
      if (typeof record?.modelId === 'string' && Number.isFinite(Number(record.ts)) && Number(record.ts) >= cutoff) {
        records.push(record)
      }
    } catch {
      // ignore malformed line
    }
  }
  return records
}

/** 最近一次探测是否仍在缓存窗口内。 */
export function cachedProbe(records, modelId, cacheMs, now = Date.now()) {
  let latest = null
  for (const record of records) {
    if (record.modelId !== modelId) continue
    if (latest === null || Number(record.ts) > Number(latest.ts)) latest = record
  }
  if (latest === null) return null
  return now - Number(latest.ts) <= cacheMs ? latest : null
}

/**
 * 真调一次免费模型（SSE 流式，TTFT 是首段 content 的时间）。
 * 429/超时/网络错误都记录成 `ok:false`，不抛异常；200 即使内容为空也算存活
 * （思考型模型可能只回 reasoning，探测前已显式 `reasoning.enabled=false`）。
 */
export async function probeOne(model, config, apiKey, { now = Date.now(), fetchImpl = fetch } = {}) {
  const startedAt = now
  const base = {
    ts: startedAt,
    modelId: model.id,
    provider: model.provider ?? DEFAULT_PROVIDER,
    ok: false,
    ttft_ms: null,
    tps: null,
    status: 0,
    empty: false,
    cost: null,
    error: null,
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), config.probeTimeoutMs)
  try {
    const response = await fetchImpl(`${config.baseURL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Title': 'dsh-free-api',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model: model.id,
        messages: [{ role: 'user', content: 'Reply with exactly: ok' }],
        max_tokens: 16,
        stream: true,
        reasoning: { enabled: false },
        stream_options: { include_usage: true },
      }),
      signal: controller.signal,
    })
    base.status = response.status
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      base.error = `HTTP ${response.status}${body.length === 0 ? '' : `: ${body.slice(0, 160)}`}`
      return base
    }
    if (response.body === null) {
      base.error = '响应没有 body'
      return base
    }
    const decoder = new TextDecoder()
    let buffer = ''
    let firstTokenAt = null
    let contentChars = 0
    let completionTokens = null
    let cost = null
    let sawDone = false
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') {
          sawDone = true
          continue
        }
        let event
        try {
          event = JSON.parse(payload)
        } catch {
          continue
        }
        const choice = event.choices?.[0]
        const delta = choice?.delta
        const text = typeof delta?.content === 'string' ? delta.content : ''
        if (text.length > 0) {
          if (firstTokenAt === null) firstTokenAt = Date.now()
          contentChars += text.length
        }
        if (Number.isFinite(Number(event.usage?.completion_tokens))) {
          completionTokens = Number(event.usage.completion_tokens)
        }
        if (Number.isFinite(Number(event.usage?.cost))) cost = Number(event.usage.cost)
      }
    }
    const finishedAt = Date.now()
    const generatedTokens = completionTokens ?? Math.max(1, Math.round(contentChars / 4))
    const generationMs = Math.max(1, firstTokenAt === null ? finishedAt - startedAt : finishedAt - firstTokenAt)
    base.ok = true
    base.ttft_ms = firstTokenAt === null ? null : firstTokenAt - startedAt
    base.tps = Math.round((generatedTokens / (generationMs / 1000)) * 10) / 10
    base.empty = contentChars === 0
    base.cost = cost
    base.error = sawDone ? null : '流在 [DONE] 前结束'
    return base
  } catch (error) {
    const aborted = controller.signal.aborted
    base.error = aborted
      ? `超时（>${config.probeTimeoutMs}ms）`
      : (error instanceof Error ? error.message : String(error))
    return base
  } finally {
    clearTimeout(timeout)
  }
}

/** 以并发 ≤ probeConcurrency 跑一轮探测；请求硬上限 = probeLimit（含缓存命中以外）。 */
export async function runProbeRound(ctx, config, paths, models, { limit, reuseCached = true, fetchImpl = fetch, now = Date.now() } = {}) {
  const budget = Math.max(1, Math.min(Number(limit ?? config.probeLimit), config.probeLimit))
  const apiKey = await resolveApiKey(ctx, config)
  if (apiKey === null) throw new Error(`free_api_probe: 未配置 ${config.apiKeyEnv}；无法发起真实探测`)
  const history = await readProbeHistory(paths, config, now)
  const candidates = models.slice(0, budget)
  const results = []
  let requests = 0
  let cursor = 0
  const worker = async () => {
    while (cursor < candidates.length) {
      const model = candidates[cursor]
      cursor += 1
      const cached = reuseCached ? cachedProbe(history, model.id, config.probeCacheMs, now) : null
      if (cached !== null) {
        results.push({ ...cached, cached: true })
        continue
      }
      requests += 1
      const record = await probeOne(model, config, apiKey, { now: Date.now(), fetchImpl })
      results.push({ ...record, cached: false })
    }
  }
  const workers = Array.from({ length: Math.min(config.probeConcurrency, candidates.length) }, () => worker())
  await Promise.all(workers)
  if (requests > 0) {
    // 一次写入完成 30 天滚动裁剪 + 追加，避免 trim 与 append 之间出现中间态。
    const fresh = results.filter(record => !record.cached)
    const combined = [...history, ...fresh].filter(record => {
      const ts = Number(record.ts)
      return Number.isFinite(ts) && now - ts <= config.historyDays * 24 * 60 * 60 * 1000
    })
    await mkdir(dirname(paths.probeHistory), { recursive: true })
    await writeFile(paths.probeHistory, combined.length === 0 ? '' : `${combined.map(record => JSON.stringify(jsonSafe(record))).join('\n')}\n`, 'utf8')
  }
  results.sort((left, right) => models.findIndex(model => model.id === left.modelId) - models.findIndex(model => model.id === right.modelId))
  return { results, requests, budget, cached: results.filter(record => record.cached).length }
}

// ---------------------------------------------------------------------------
// 切换层（#97）
// ---------------------------------------------------------------------------

async function loadState(paths) {
  const state = await readJson(paths.state, null)
  return state !== null && typeof state === 'object' && typeof state.sessions === 'object' && state.sessions !== null
    ? { version: 1, sessions: state.sessions }
    : { version: 1, sessions: {} }
}

async function saveState(paths, state) {
  await writeJsonAtomic(paths.state, jsonSafe(state))
}

function selectionMatches(left, right) {
  return left !== null && right !== null && typeof left === 'object' && typeof right === 'object'
    && left.provider === right.provider && left.model === right.model
}

function selectionOf(selection) {
  if (selection === null || typeof selection !== 'object') return null
  const out = { provider: String(selection.provider), model: String(selection.model) }
  if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.length > 0) {
    out.reasoningEffort = selection.reasoningEffort
  }
  return out
}

/** profile 的 `llm` 里是否注册了 openrouter 路由（方案 §5 的启动自检）。 */
export function providerAvailable(ctx) {
  try {
    const llm = ctx?.get?.('llm')
    if (llm === undefined || llm === null || typeof llm.listProviders !== 'function') return false
    return llm.listProviders().some(provider => provider?.id === DEFAULT_PROVIDER)
  } catch {
    return false
  }
}

/**
 * provider 的模型目录（llm-pi-ai）是否认识这只模型。目录成员资格不影响核心路由，
 * 但模型切换时的上下文压缩需要 provider 能解析该模型的容量；不认识就会以
 * `MODEL_SWITCH_COMPACTION_FAILED` 失败。切换前先问一次，避免把用户卡在坏 id 上。
 */
async function targetAvailable(ctx, entry) {
  const llm = ctx?.get?.('llm')
  if (llm === undefined || llm === null || typeof llm.isModelInCatalog !== 'function') return true
  try {
    return await llm.isModelInCatalog(entry.provider ?? DEFAULT_PROVIDER, entry.id) === true
  } catch {
    // 目录查询本身失败时不做阻断判断（真正的失败由请求路径/降级链接住）。
    return true
  }
}

function resolveAgent(ctx, sessionId, exec) {
  const id = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : exec?.agent?.id
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error('未指定 sessionId，且当前工具调用没有所属 session；请显式传 sessionId')
  }
  if (exec?.agent !== undefined && exec.agent.id === id) return { id, agent: exec.agent }
  const agents = ctx?.get?.('agents')
  const agent = agents?.get?.(id)
  if (agent === undefined || agent === null) {
    throw new Error(`会话 ${id} 未运行：freeApiPlugin 只支持 live session，请先打开该会话（不会偷偷拉起）`)
  }
  return { id, agent }
}

/** 工具入口的开关检查；`off` 不受 enabled 限制，避免关不回去。 */
function assertEnabled(config) {
  if (config.enabled !== true) {
    throw new Error('freeApiPlugin 未启用：请在 设置 → 插件 → free-api 打开开关（默认关闭，免费档会限流）')
  }
}

async function logEvent(paths, event) {
  try {
    await appendJsonLine(paths.events, { ts: new Date().toISOString(), ...event })
  } catch {
    // 插件日志失败不能影响切换本身。
  }
}

async function switchTo(ctx, config, paths, target, { sessionId, exec }) {
  assertEnabled(config)
  if (!providerAvailable(ctx)) {
    throw new Error(`freeApiPlugin: 当前 profile 没有 ${DEFAULT_PROVIDER} 路由，无法切换；请先配置 llm-pi-ai 的 openrouter provider`)
  }
  const { id, agent } = resolveAgent(ctx, sessionId, exec)
  const current = selectionOf(agent.model.current())
  if (current === null) throw new Error(`会话 ${id} 没有可记录的模型选择，无法快照原模型`)
  const state = await loadState(paths)
  const existing = state.sessions[id]
  const baseline = existing !== undefined && selectionMatches(existing.free, current)
    ? existing.baseline
    : current
  const free = { provider: target.provider ?? DEFAULT_PROVIDER, model: target.id }
  agent.model.select(free)
  state.sessions[id] = {
    baseline,
    free,
    selectedAt: new Date().toISOString(),
    consecutiveFailures: existing?.consecutiveFailures ?? 0,
    lastFailure: existing?.lastFailure ?? null,
    lastFallback: existing?.lastFallback ?? null,
  }
  await saveState(paths, state)
  await logEvent(paths, { type: 'switch', sessionId: id, from: baseline, to: free })
  return { sessionId: id, before: baseline, after: free, rank: target.rank ?? null }
}

async function switchOff(ctx, config, paths, { sessionId, exec }) {
  const { id, agent } = resolveAgent(ctx, sessionId, exec)
  const state = await loadState(paths)
  const existing = state.sessions[id]
  if (existing === undefined) {
    return { sessionId: id, restored: false, reason: '该会话不在免费模式（没有插件快照）', current: selectionOf(agent.model.current()) }
  }
  const current = selectionOf(agent.model.current())
  if (!selectionMatches(existing.free, current)) {
    delete state.sessions[id]
    await saveState(paths, state)
    await logEvent(paths, { type: 'off-skip', sessionId: id, current, free: existing.free })
    return {
      sessionId: id,
      restored: false,
      reason: '用户已手动改过模型；off 不覆盖新选择，只清除免费标记',
      current,
    }
  }
  agent.model.select(existing.baseline)
  delete state.sessions[id]
  await saveState(paths, state)
  await logEvent(paths, { type: 'off', sessionId: id, from: existing.free, to: existing.baseline })
  return { sessionId: id, restored: true, current: selectionOf(agent.model.current()), restoredTo: existing.baseline }
}

/** 自动降级：选下一个免费候选（跳过当前），并把选择写回 session。 */
async function fallbackToNext(ctx, config, paths, ranked, sessionId, failedModelId) {
  if (config.fallbackChain !== true) return null
  // 从失败者之后继续找（不是回到第 1 名），末尾再绕回开头；绝不原地重试同一只。
  const failedIndex = ranked.findIndex(entry => entry.id === failedModelId)
  const ordered = failedIndex >= 0 ? [...ranked.slice(failedIndex + 1), ...ranked.slice(0, failedIndex)] : ranked
  const next = ordered.find(entry => entry.id !== failedModelId)
  if (next === undefined) return null
  const agents = ctx?.get?.('agents')
  const agent = agents?.get?.(sessionId)
  if (agent === undefined || agent === null) return null
  const free = { provider: next.provider ?? DEFAULT_PROVIDER, model: next.id }
  agent.model.select(free)
  const state = await loadState(paths)
  const existing = state.sessions[sessionId]
  if (existing !== undefined) {
    state.sessions[sessionId] = {
      ...existing,
      free,
      lastFallback: { at: new Date().toISOString(), from: failedModelId, to: next.id },
    }
    await saveState(paths, state)
  }
  await logEvent(paths, { type: 'fallback', sessionId, from: failedModelId, to: next.id })
  return next
}

/** 连续失败计数；达到阈值自动 off 并留下可读原因。 */
async function recordFailure(ctx, config, paths, sessionId, failure) {
  const state = await loadState(paths)
  const existing = state.sessions[sessionId]
  if (existing === undefined) return { failures: 0, autoOff: false }
  const failures = Number(existing.consecutiveFailures ?? 0) + 1
  const reason = failure?.message ?? failure?.code ?? 'unknown'
  if (failures >= config.autoOffAfterFailures) {
    const agents = ctx?.get?.('agents')
    const agent = agents?.get?.(sessionId)
    if (agent !== undefined && agent !== null) agent.model.select(existing.baseline)
    delete state.sessions[sessionId]
    state.lastAutoOff = { at: new Date().toISOString(), sessionId, reason, failures }
    await saveState(paths, state)
    await logEvent(paths, { type: 'auto-off', sessionId, reason, failures })
    return { failures, autoOff: true, reason }
  }
  state.sessions[sessionId] = {
    ...existing,
    consecutiveFailures: failures,
    lastFailure: { at: new Date().toISOString(), reason },
  }
  await saveState(paths, state)
  await logEvent(paths, { type: 'failure', sessionId, reason, failures })
  return { failures, autoOff: false, reason }
}

/**
 * 降级链入口：只处理「普通对话 + 命中该 session 免费选择」的请求。
 *
 * 失败以 `finish {reason:{kind:'error'}}` chunk 到达（适配器错误不会 throw）。
 * 在**还没向消费方吐过任何内容**时，换下一个免费模型重试；一旦已经流式输出过
 * 内容就不能安全重试（会把两段输出拼在一起），直接把原失败交还。同一步骤最多
 * `maxFallbacksPerStep` 次重试（默认 1），不会形成重试风暴。
 */
function installFallback(ctx, config, paths) {
  // 用 symbol 标记内部重试请求，避免再次被本监听器接管造成递归。
  const retryMarker = Symbol('free-api-fallback-retry')
  const isVisibleChunk = chunk => chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta'
    || chunk?.type === 'tool-call-delta'

  ctx.on('llm/stream', async function* (options, next) {
    if (options?.[retryMarker] === true) {
      yield* next()
      return
    }
    if (config.enabled !== true || config.fallbackChain !== true || options?.purpose !== undefined) {
      yield* next()
      return
    }
    const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : String(options?.sessionId ?? '')
    if (sessionId.length === 0) {
      yield* next()
      return
    }
    let state
    try {
      state = await loadState(paths)
    } catch {
      yield* next()
      return
    }
    const existing = state.sessions[sessionId]
    if (existing === undefined || !selectionMatches(existing.free, { provider: options.provider, model: options.model })) {
      yield* next()
      return
    }
    let ranked
    try {
      const { pool } = await ensurePool(ctx, config, paths)
      ranked = rankPool(pool.models, config, await readProbeHistory(paths, config))
    } catch {
      yield* next()
      return
    }

    let attempts = 0
    let currentOptions = options
    while (true) {
      let failure = null
      let finishChunk = null
      const buffered = []
      let emitted = false
      const llm = ctx.get?.('llm')
      if (attempts > 0 && (llm === undefined || llm === null || typeof llm.stream !== 'function')) {
        await recordFailure(ctx, config, paths, sessionId, failure)
        yield { type: 'finish', reason: { kind: 'error', failure } }
        return
      }
      const stream = attempts === 0 ? next() : llm.stream(currentOptions)
      for await (const chunk of stream) {
        if (chunk?.type === 'finish') {
          if (chunk.reason?.kind === 'error') {
            failure = chunk.reason.failure ?? { message: 'unknown provider failure' }
            break
          }
          finishChunk = chunk
          break
        }
        if (!emitted && isVisibleChunk(chunk)) {
          for (const pending of buffered) yield pending
          buffered.length = 0
          emitted = true
        }
        if (emitted) yield chunk
        else buffered.push(chunk)
      }

      if (failure === null) {
        if (!emitted) for (const pending of buffered) yield pending
        if (finishChunk !== null) yield finishChunk
        // 成功一次即清空连续失败计数（状态文件里只留下 durability 记录）。
        try {
          const cleared = await loadState(paths)
          if (cleared.sessions[sessionId] !== undefined && Number(cleared.sessions[sessionId].consecutiveFailures ?? 0) > 0) {
            cleared.sessions[sessionId].consecutiveFailures = 0
            cleared.sessions[sessionId].lastFailure = null
            await saveState(paths, cleared)
          }
        } catch {
          // 计数清理失败不影响已经成功的回答。
        }
        return
      }

      // 已输出过内容 → 不能安全重试；直接记录并交还原失败。
      if (emitted || attempts >= config.maxFallbacksPerStep) {
        await recordFailure(ctx, config, paths, sessionId, failure)
        yield { type: 'finish', reason: { kind: 'error', failure } }
        return
      }

      const nextFree = await fallbackToNext(ctx, config, paths, ranked, sessionId, options.model)
      if (nextFree === null) {
        await recordFailure(ctx, config, paths, sessionId, failure)
        yield { type: 'finish', reason: { kind: 'error', failure } }
        return
      }
      attempts += 1
      const { reasoningEffort: _drop, ...rest } = currentOptions
      currentOptions = {
        ...rest,
        provider: nextFree.provider ?? DEFAULT_PROVIDER,
        model: nextFree.id,
        [retryMarker]: true,
      }
    }
  })
}

/**
 * 兜底：模型切换的上下文压缩在 `llm/stream` 之前失败（典型：provider 目录不认识
 * 该模型，错误码 MODEL_SWITCH_COMPACTION_FAILED）。这类失败不经过降级链，监听
 * `agent/error` 把该 session 切到下一只免费模型，让用户下一次对话继续可用；
 * 备选耗尽或连续失败达阈值时走同一套自关逻辑。
 */
function installModelErrorGuard(ctx, config, paths) {
  ctx.on('agent/error', ({ agent, error }) => {
    if (config.enabled !== true || config.fallbackChain !== true) return
    if (error?.code !== 'MODEL_SWITCH_COMPACTION_FAILED') return
    void (async () => {
      const sessionId = agent?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      try {
        const state = await loadState(paths)
        const existing = state.sessions[sessionId]
        if (existing === undefined) return
        if (!selectionMatches(existing.free, selectionOf(agent.model.current()))) return
        const { pool } = await ensurePool(ctx, config, paths)
        const ranked = rankPool(pool.models, config, await readProbeHistory(paths, config))
        const nextFree = await fallbackToNext(ctx, config, paths, ranked, sessionId, existing.free.model)
        if (nextFree === null) {
          await recordFailure(ctx, config, paths, sessionId, { message: 'no free alternative after model switch failure' })
        }
      } catch {
        // 兜底监听器不能把插件自己变成新的错误源。
      }
    })()
  })
}

// ---------------------------------------------------------------------------
// 工具层
// ---------------------------------------------------------------------------

const listOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    enabled: { type: 'boolean', required: true },
    stale: { type: 'boolean', required: true },
    fetchedAt: { type: 'string', required: true },
    catalogVersion: { type: 'string', required: true },
    count: { type: 'number', required: true },
    warning: { type: 'string' },
    models: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
  },
}

function renderList(value) {
  const lines = [
    `freeApiPlugin：${value.enabled ? '已启用' : '未启用（设置 → 插件 → free-api）'}`,
    `免费池 ${value.count} 只 · 目录 ${value.catalogVersion} · 抓取于 ${value.fetchedAt}${value.stale ? '（stale）' : ''}`,
  ]
  if (value.warning) lines.push(`注意：${value.warning}`)
  for (const model of value.models) {
    const metrics = model.uptime7d === null ? '未探测' : `uptime ${Math.round(model.uptime7d * 100)}%`
    lines.push(`${model.rank}. ${model.id} · T${model.vendorTier} · ${model.quantization} · ${model.paramsB === null ? '参数未知' : `${model.paramsB}B`} · ${metrics}${model.mainEligible ? '' : ' · 仅备选'}`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function rankedSummary(entry) {
  return {
    rank: entry.rank,
    id: entry.id,
    name: entry.name,
    vendor: entry.vendor,
    vendorTier: entry.vendorTier,
    quantization: entry.quantTier === 1 ? 'native' : entry.quantTier === 2 ? 'fp8' : 'int',
    paramsB: entry.paramsB,
    contextLength: entry.contextLength,
    maxOutput: entry.maxOutput,
    uptime7d: entry.stats?.uptime ?? null,
    ttftMs: entry.stats?.ttftMs ?? null,
    tps: entry.stats?.tps ?? null,
    mainEligible: entry.mainEligible === true,
  }
}

/** 注册五个工具；`apply` 是 cordis 入口。 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const paths = storagePaths()
  const logger = ctx.logger ?? console

  if (config.enabled && !providerAvailable(ctx)) {
    logger.warn?.(`freeApiPlugin: enabled=true 但 profile 没有 ${DEFAULT_PROVIDER} 路由，切换将降级为只读建议`)
  }

  installFallback(ctx, config, paths)
  installModelErrorGuard(ctx, config, paths)

  ctx.tools.register(defineTool({
    name: 'free_api_list',
    description: '列出当前 OpenRouter 免费池与四层字典序排名（厂商 → 量化 → 参数量 → 实测）。'
      + '只读、零成本。目录过期会自动重新抓取；抓取失败时保留上一份池子并标记 stale。',
    parameters: {
      refresh: { type: 'boolean', description: '强制重新抓取 OpenRouter 目录（默认 false，6h 内复用缓存）' },
      includeIneligible: { type: 'boolean', description: '同时列出 7 日成功率不达标、只进备选链的模型（默认 false）' },
    },
    output: { schema: listOutputSchema, render: (_args, value) => renderList(value) },
    async execute(args) {
      const { pool, stale, error } = await ensurePool(ctx, config, paths, { refresh: args?.refresh === true })
      const ranked = rankPool(pool.models, config, await readProbeHistory(paths, config))
      const visible = args?.includeIneligible === true ? ranked : ranked.filter(entry => entry.mainEligible)
      return jsonSafe({
        enabled: config.enabled === true,
        stale,
        fetchedAt: pool.fetchedAt,
        catalogVersion: pool.catalogVersion,
        count: visible.length,
        ...(error === null ? {} : { warning: error }),
        models: visible.map(rankedSummary),
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'free_api_switch',
    description: '把指定 live session 切到排名第 N（默认第 1）或指定 id 的免费模型；'
      + '切换前把原模型快照写进插件状态，free_api_off 时精确还原。只走既有的 model/selection 投影。',
    parameters: {
      sessionId: { type: 'string', description: '目标 session；省略时用当前工具调用所属 session' },
      rank: { type: 'number', description: '免费池排名（1 = 最优；默认 1）' },
      modelId: { type: 'string', description: '直接指定免费模型 id（必须已在免费池中）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          before: { type: 'object', additionalProperties: true, required: true },
          after: { type: 'object', additionalProperties: true, required: true },
          rank: { type: 'number' },
          skipped: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已切换 ${value.sessionId}：${value.before.provider}/${value.before.model} → ${value.after.provider}/${value.after.model}（排名 ${value.rank ?? '-'}）。`
          + (value.skipped.length === 0 ? '' : `跳过 ${value.skipped.length} 只 provider 目录外的模型：${value.skipped.map(item => item.id).join(', ')}。`)
          + 'free_api_off 可回滚。',
      }],
    },
    async execute(args, exec) {
      const { pool } = await ensurePool(ctx, config, paths)
      const ranked = rankPool(pool.models, config, await readProbeHistory(paths, config))
      const skipped = []
      let target
      if (typeof args?.modelId === 'string' && args.modelId.length > 0) {
        target = ranked.find(entry => entry.id === args.modelId)
        if (target === undefined) throw new Error(`free_api_switch: ${args.modelId} 不在当前免费池中（neverPaid 会丢弃付费模型）`)
        if (config.neverPaid && !isZeroPrice({ prompt: target.pricing?.prompt, completion: target.pricing?.completion })) {
          throw new Error(`free_api_switch: ${args.modelId} 价格非 0，neverPaid 拒绝切换`)
        }
        if (!(await targetAvailable(ctx, target))) {
          throw new Error(`free_api_switch: ${target.id} 不在当前 profile 的 ${DEFAULT_PROVIDER} 模型目录中；`
            + '请先在 llm-pi-ai provider 的 models 里声明它（contextWindow/maxTokens），或换一只')
        }
      } else {
        const rank = Number.isFinite(Number(args?.rank)) ? Math.max(1, Math.trunc(Number(args.rank))) : 1
        const eligible = ranked.filter(entry => entry.mainEligible)
        const ordered = eligible.length > 0 ? eligible : ranked
        for (let index = Math.max(0, rank - 1); index < ordered.length; index += 1) {
          const candidate = ordered[index]
          if (await targetAvailable(ctx, candidate)) {
            target = candidate
            break
          }
          skipped.push({ id: candidate.id, reason: '不在 provider 模型目录中（需先在 llm-pi-ai 声明）' })
        }
        if (target === undefined) {
          throw new Error(`free_api_switch: 排名 ${rank} 之后没有可用的免费模型（${skipped.length} 只不在 provider 目录）；`
            + '请先在 llm-pi-ai 里声明模型或刷新 provider 目录')
        }
      }
      const result = await switchTo(ctx, config, paths, target, { sessionId: args?.sessionId, exec })
      return jsonSafe({ ...result, skipped, message: '切换完成' })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'free_api_status',
    description: '查看指定 session 当前是否处于免费模式、用的是哪只、原模型快照、剩余备选与最近降级原因。',
    parameters: {
      sessionId: { type: 'string', description: '目标 session；省略时用当前工具调用所属 session' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean', required: true },
          providerAvailable: { type: 'boolean', required: true },
          sessionId: { type: 'string', required: true },
          live: { type: 'boolean', required: true },
          freeMode: { type: 'boolean', required: true },
          current: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          baseline: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          free: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          alternatives: { type: 'array', items: { type: 'string' }, required: true },
          consecutiveFailures: { type: 'number', required: true },
          lastFailure: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          lastFallback: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          lastAutoOff: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.message,
      }],
    },
    async execute(args, exec) {
      const { pool } = await ensurePool(ctx, config, paths)
      const ranked = rankPool(pool.models, config, await readProbeHistory(paths, config))
      let id = typeof args?.sessionId === 'string' && args.sessionId.length > 0 ? args.sessionId : exec?.agent?.id
      if (typeof id !== 'string' || id.length === 0) id = ''
      const state = await loadState(paths)
      const existing = state.sessions[id]
      const agents = ctx?.get?.('agents')
      const agent = id.length === 0 ? undefined : (exec?.agent?.id === id ? exec.agent : agents?.get?.(id))
      const current = agent === undefined ? null : selectionOf(agent.model.current())
      const freeMode = existing !== undefined && selectionMatches(existing.free, current)
      const alternatives = ranked
        .filter(entry => existing === undefined || entry.id !== existing.free?.model)
        .slice(0, 5)
        .map(entry => entry.id)
      const message = existing === undefined
        ? `会话 ${id || '（未指定）'}：未启用免费模式；当前 ${current === null ? '未知' : `${current.provider}/${current.model}`}`
        : `会话 ${id}：${freeMode ? '免费模式' : '免费标记已失效（当前模型被手动改过）'}，`
          + `当前 ${current === null ? '未知' : `${current.provider}/${current.model}`}，原模型 ${existing.baseline.provider}/${existing.baseline.model}，`
          + `剩余备选 ${alternatives.length}；连续失败 ${existing.consecutiveFailures ?? 0}`
          + (state.lastAutoOff === undefined ? '' : `；上次自关：${state.lastAutoOff.reason}`)
      return jsonSafe({
        enabled: config.enabled === true,
        providerAvailable: providerAvailable(ctx),
        sessionId: id,
        live: agent !== undefined,
        freeMode,
        current,
        baseline: existing?.baseline ?? null,
        free: existing?.free ?? null,
        alternatives,
        consecutiveFailures: Number(existing?.consecutiveFailures ?? 0),
        lastFailure: existing?.lastFailure ?? null,
        lastFallback: existing?.lastFallback ?? null,
        lastAutoOff: state.lastAutoOff ?? null,
        message,
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'free_api_probe',
    description: '真实调用免费模型刷新 uptime/TTFT（默认最多 8 只、并发 2，结果缓存 6h）。'
      + '只打免费池里的模型；429/超时记录为失败而不抛异常。',
    parameters: {
      models: { type: 'array', items: { type: 'string' }, description: '指定免费模型 id 列表（默认按排名取前 N）' },
      limit: { type: 'number', description: '本轮最多探测几只（默认 8，且不超过配置 probeLimit）' },
      reuseCached: { type: 'boolean', description: '复用 6h 内缓存（默认 true；false 强制重打）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean', required: true },
          requests: { type: 'number', required: true },
          budget: { type: 'number', required: true },
          cached: { type: 'number', required: true },
          results: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args) {
      if (config.enabled !== true) {
        throw new Error('freeApiPlugin 未启用：请在 设置 → 插件 → free-api 打开开关后再探测')
      }
      const { pool } = await ensurePool(ctx, config, paths)
      const ranked = rankPool(pool.models, config, await readProbeHistory(paths, config))
      const requested = Array.isArray(args?.models) && args.models.length > 0
        ? ranked.filter(entry => args.models.includes(entry.id))
        : ranked
      if (requested.length === 0) throw new Error('free_api_probe: 指定的模型不在免费池中（neverPaid 会丢弃付费模型）')
      const run = await runProbeRound(ctx, config, paths, requested, {
        limit: args?.limit,
        reuseCached: args?.reuseCached !== false,
      })
      const okCount = run.results.filter(record => record.ok === true).length
      return jsonSafe({
        enabled: true,
        requests: run.requests,
        budget: run.budget,
        cached: run.cached,
        results: run.results,
        message: `探测完成：${run.results.length} 只，真实请求 ${run.requests} 次（预算 ${run.budget}，缓存命中 ${run.cached}），存活 ${okCount} 只。`,
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'free_api_off',
    description: '把指定 session 切回切换前的原模型并清除免费标记。用户手动改过模型时不覆盖新选择；'
      + '不受 enabled 开关限制，任何时候都能回滚。',
    parameters: {
      sessionId: { type: 'string', description: '目标 session；省略时用当前工具调用所属 session' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          restored: { type: 'boolean', required: true },
          reason: { type: 'string' },
          current: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          restoredTo: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const result = await switchOff(ctx, config, paths, { sessionId: args?.sessionId, exec })
      const message = result.restored
        ? `已回滚 ${result.sessionId} 到 ${result.restoredTo.provider}/${result.restoredTo.model}`
        : `${result.sessionId} 未回滚：${result.reason}`
      return jsonSafe({ ...result, message })
    },
  }))
}

export default { name, inject, Config, apply }
