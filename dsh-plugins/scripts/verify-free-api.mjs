// scripts/verify-free-api.mjs —— freeApiPlugin v0.1 自动验证。
//
// 覆盖：
//   1. 数据层（#95）：真实 2026-12-08 OpenRouter 目录快照 → 免费池恰 11 只；
//      G0/G2 剔除路由/隐身/音频输出/无 tools/小上下文；零价并集；抓取失败保留旧池。
//   2. 排序层（#96）：四层字典序逐行、550B>120B、native>FP8>INT、参数未知不抢第一、
//      稳定排序、7 日实测只做同层 tiebreak。
//   3. 切换层（#97）：switch/status/off、精确回滚、用户手动改过不覆盖、非 live 会话报错、
//      未启用报错、neverPaid 拒绝付费模型。
//   4. 探测层（#98）：预算 ≤8、并发 ≤2、429 记为 ok:false、6h 缓存、30 天裁剪。
//   5. 降级层（#99）：429 一次失败切下一只；已输出内容不重试；连续 3 次自关并回滚。
//   6. 交付层（#100）：install.ps1 幂等 / -Only / -Uninstall（有 PowerShell 时）。
//   7. 真机（默认联网，--offline 关闭）：真实 OpenRouter 目录 + 2 只免费模型探测。
//
// 用法：node dsh-plugins/scripts/verify-free-api.mjs [--offline] [--no-install]

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = join(root, 'plugins', 'free-api-dsh-plugin')
const payloadDir = join(pkg, 'plugins', 'free-api')
const fixturePath = join(pkg, 'fixtures', 'openrouter-models-2026-12-08.json')
const installer = join(pkg, 'install.ps1')
const validator = join(root, 'scripts', 'validate-patch.mjs')
/** 真实凭证位置必须在单测改写 DSH_HOME 之前记下来。 */
const originalHome = process.env.DSH_HOME ?? join(process.env.HOME ?? '', '.dsh')

const offline = process.argv.includes('--offline')
const skipInstall = process.argv.includes('--no-install')

let failures = 0
let passed = 0
const ok = (cond, name) => {
  if (cond) {
    passed += 1
    console.log(`  ok - ${name}`)
  } else {
    failures += 1
    console.error(`  FAIL - ${name}`)
  }
}
const section = title => console.log(`\n${title}`)

/** 递归找 undefined（dsh 会拒绝 "not lossless JSON" 的工具输出）。 */
function undefinedPaths(value, path = '$', found = []) {
  if (value === undefined) {
    found.push(path)
    return found
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => undefinedPaths(item, `${path}[${index}]`, found))
    return found
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) undefinedPaths(value[key], `${path}.${key}`, found)
  }
  return found
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function writeStub(scope, name, body) {
  const dir = join(scope, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}`, version: '0.0.0', type: 'module', main: 'index.js' }), 'utf8')
  writeFileSync(join(dir, 'index.js'), body, 'utf8')
}

/** 把真实载荷复制到桩 @deepseek-ai/* 旁边，脱离 dsh 安装也能 import。 */
async function loadPayload(base) {
  const dir = join(base, 'payload')
  mkdirSync(dir, { recursive: true })
  copyFileSync(join(payloadDir, 'index.js'), join(dir, 'index.js'))
  copyFileSync(join(payloadDir, 'package.json'), join(dir, 'package.json'))
  const scope = join(base, 'node_modules', '@deepseek-ai')
  writeStub(scope, 'dsh-tools', 'export const defineTool = (def) => def;\n')
  writeStub(scope, 'dsh-credentials', 'export const credentialRef = (name) => ({ name });\n')
  writeStub(scope, 'schemastery', [
    'const chain = () => { const node = {}; node.role = () => node; node.default = () => node; node.volatile = () => node; return node };',
    'export default { object: (spec) => spec, string: chain, natural: chain, boolean: chain, number: chain, array: chain, dict: chain };',
    '',
  ].join('\n'))
  return import(pathToFileURL(join(dir, 'index.js')).href)
}

function makeHome(base, tag) {
  const home = mkdtempSync(join(base, `home-${tag}-`))
  process.env.DSH_HOME = home
  return home
}

function makeAgent(agents, id, initial = { provider: 'deepseek-official', model: 'deepseek-flash' }) {
  let selection = { ...initial }
  const agent = {
    id,
    model: {
      current: () => (selection === null ? undefined : { ...selection }),
      select: next => { selection = { ...next } },
    },
    get selection() { return selection },
  }
  agents.set(id, agent)
  return agent
}

function makeCtx() {
  const tools = new Map()
  const listeners = []
  const handlers = new Map()
  const agents = new Map()
  const llm = { listProviders: () => [{ id: 'openrouter' }], stream: null }
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: id => agents.get(id) }
      if (name === 'llm') return llm
      return undefined
    },
    tools: { register: def => tools.set(def.name, def) },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      if (event === 'llm/stream') listeners.push(handler)
      return () => {}
    },
    logger: { warn() {}, info() {}, error() {} },
    llm,
  }
  return { ctx, tools, listeners, handlers, agents, llm }
}

/** 合成一条目录条目，默认满足全部准入。 */
function model(id, overrides = {}) {
  const base = {
    id,
    name: id,
    context_length: 200_000,
    pricing: { prompt: '0', completion: '0' },
    architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    supported_parameters: ['tools'],
    top_provider: { max_completion_tokens: 8192 },
  }
  return { ...base, ...overrides }
}

function sseStream(events) {
  return new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(new TextEncoder().encode(event))
      controller.close()
    },
  })
}

function fakeFetch(events, { status = 200, bodyText = '' } = {}) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    body: status >= 200 && status < 300 ? sseStream(events) : null,
    text: async () => bodyText,
  })
}

const SUCCESS_EVENTS = [
  'data: {"choices":[{"delta":{"content":"ok"}}],"usage":null}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"completion_tokens":2,"cost":0}}\n\n',
  'data: [DONE]\n\n',
]

async function collect(iterator) {
  const chunks = []
  for await (const chunk of iterator) chunks.push(chunk)
  return chunks
}

function resolveLiveKey() {
  if (typeof process.env.OPENROUTER_API_KEY === 'string' && process.env.OPENROUTER_API_KEY.length > 0) {
    return process.env.OPENROUTER_API_KEY
  }
  const file = join(originalHome, '.credentials.yaml')
  if (!existsSync(file)) return null
  const text = readFileSync(file, 'utf8')
  const match = text.match(/^\s*OPENROUTER_API_KEY:\s*(.+?)\s*$/m)
  return match === null ? null : match[1].replace(/^['"]|['"]$/g, '')
}

function findPowerShell() {
  for (const name of ['pwsh', 'powershell']) {
    const result = spawnSync(name, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' })
    if (result.status === 0) return name
  }
  return null
}

async function main() {
  const base = mkdtempSync(join(tmpdir(), 'free-api-verify-'))
  const api = await loadPayload(base)
  const catalog = readJson(fixturePath)
  const fixtureConfig = api.normalizeConfig({})
  const built = api.buildPool(catalog, fixtureConfig)
  const expectedRanking = [
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'google/gemma-4-31b-it:free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    'google/gemma-4-26b-a4b-it:free',
    'nvidia/nemotron-3.5-super-vl:free',
    'nvidia/nemotron-3.5-lightning:free',
    'liquid/lfm-3-1.7b:free',
    '~recursive/flint-latest:free',
    'recursive/flint-v1.1:free',
    'scaledown/toolcall:free',
    'particle-ai/particle-1:free',
  ]

  section('1. 数据层（#95）：真实目录快照 → 免费池')
  ok(fixtureConfig.neverPaid === true, '1-1 默认 neverPaid=true')
  ok(fixtureConfig.enabled === false, '1-2 默认 enabled=false')
  ok(fixtureConfig.apiKeyEnv === 'OPENROUTER_API_KEY', '1-2b volatile 包装外的配置项保持字符串值')
  ok(api.normalizeConfig({ enabled: { get: () => true } }).enabled === true, '1-2c volatile 包装的 enabled 被正确解包')
  ok(built.models.length === 11, `1-3 免费池恰为 11 只（实际 ${built.models.length}）`)
  ok(JSON.stringify(built.models.map(item => item.id).sort()) === JSON.stringify([...expectedRanking].sort()), '1-4 免费池 id 集合与方案 §4 的 11 只一致')
  const rejectedIds = new Set(built.rejected.map(item => item.id))
  ok(rejectedIds.has('openrouter/free') && built.rejected.find(item => item.id === 'openrouter/free').reason.includes('G0'), '1-5 G0 剔除 OpenRouter 自己的路由 id')
  ok(rejectedIds.has('stealth/tinsel-alpha'), '1-6 G0 剔除匿名隐身厂商')
  ok(rejectedIds.has('google/lyria-3-pro-preview') && rejectedIds.has('google/lyria-3-clip-preview'), '1-7 G2 剔除音频输出模型')
  ok(built.catalogSize === catalog.data.length && built.catalogVersion.length === 16, '1-8 目录版本/大小落盘字段完整')

  const synthetic = {
    data: [
      model('acme/good-7b'),
      model('acme/no-tools', { supported_parameters: [] }),
      model('acme/audio-out', { architecture: { input_modalities: ['text'], output_modalities: ['text', 'audio'] } }),
      model('acme/small-ctx', { context_length: 8000 }),
      model('acme/small-out', { top_provider: { max_completion_tokens: 1024 } }),
      model('acme/paid', { pricing: { prompt: '0.1', completion: '0.2' } }),
      model('acme/zero-but-not-free', { pricing: { prompt: '0', completion: '0' } }),
      model('acme/free-tag-but-paid', { id: 'acme/free-tag-but-paid:free', pricing: { prompt: '1', completion: '1' } }),
      model('openrouter/free'),
      model('stealth/hidden'),
    ],
  }
  const syntheticPool = api.buildPool(synthetic, fixtureConfig)
  ok(syntheticPool.models.some(item => item.id === 'acme/good-7b'), '1-9 满足 G0–G2 的模型进入免费池')
  ok(syntheticPool.models.some(item => item.id === 'acme/zero-but-not-free'), '1-10 零价但无 :free 后缀也纳入（并集）')
  ok(!syntheticPool.models.some(item => item.id === 'acme/no-tools'), '1-11 不支持 tools 被 G2 剔除')
  ok(!syntheticPool.models.some(item => item.id === 'acme/audio-out'), '1-12 多模态输出被 G2 剔除')
  ok(!syntheticPool.models.some(item => item.id === 'acme/small-ctx'), '1-13 小上下文被 G2 剔除')
  ok(!syntheticPool.models.some(item => item.id === 'acme/small-out'), '1-14 小 max_output 被 G2 剔除')
  ok(!syntheticPool.models.some(item => item.id === 'acme/paid'), '1-15 付费模型被 G1 剔除')
  ok(!syntheticPool.models.some(item => item.id === 'acme/free-tag-but-paid'), '1-16 :free 但价格非 0 被 neverPaid 剔除')
  ok(!syntheticPool.models.some(item => item.id === 'openrouter/free' || item.id === 'stealth/hidden'), '1-17 路由/隐身厂商不因零价准入')

  section('2. 排序层（#96）：四层字典序')
  const ranked = api.rankPool(built.models, fixtureConfig, [])
  ok(JSON.stringify(ranked.map(entry => entry.id)) === JSON.stringify(expectedRanking), '2-1 真实目录排名与方案 §4 表格逐行一致')
  ok(ranked[0].vendorTier === 1 && ranked[0].paramsB === 550, '2-2 第一名是 NVIDIA 550B（一线 + 最大权重）')
  ok(ranked.filter(entry => entry.vendorTier === 3).every(entry => ranked.indexOf(entry) >= 7), '2-3 白牌厂商全部殿后')
  const rerun = api.rankPool(built.models, fixtureConfig, [])
  ok(JSON.stringify(ranked.map(entry => entry.id)) === JSON.stringify(rerun.map(entry => entry.id)), '2-4 稳定排序：重复跑顺序不变')

  ok(api.parseParamsB({ id: 'nemotron-3-ultra-550b-a55b' }) === 550, '2-5 550b-a55b 解析为总参 550B（不是 active 55B）')
  ok(api.parseParamsB({ id: 'gemma-4-31b-it' }) === 31, '2-6 gemma-4-31b-it → 31B')
  ok(api.parseParamsB({ id: 'lfm-3-1.7b' }) === 1.7, '2-7 小数参数 1.7B')
  ok(api.parseParamsB({ id: 'particle-1' }) === null, '2-8 解析不出返回 null（不猜）')
  ok(api.quantizationOf({ id: 'x-70b-fp8' }) === 2 && api.quantizationOf({ id: 'x-70b-int4' }) === 3 && api.quantizationOf({ id: 'x-70b' }) === 1, '2-9 量化档位 native < FP8 < INT')
  ok(api.vendorOf('~recursive/flint-latest:free') === 'recursive', '2-10 ~ 前缀别名仍解析到 recursive 厂商')

  const sameVendor = api.buildPool({
    data: [
      model('acme/known-120b'),
      model('acme/known-550b'),
      model('acme/unknown-xxl'),
      model('acme/fp8-70b-fp8'),
      model('acme/int4-70b-int4'),
      model('acme/native-70b'),
    ],
  }, fixtureConfig).models
  const sameVendorRanked = api.rankPool(sameVendor, fixtureConfig, [])
  ok(sameVendorRanked.findIndex(entry => entry.id === 'acme/known-550b') < sameVendorRanked.findIndex(entry => entry.id === 'acme/known-120b'), '2-11 同厂商同量化：550B 排在 120B 之前')
  ok(sameVendorRanked.findIndex(entry => entry.id === 'acme/native-70b') < sameVendorRanked.findIndex(entry => entry.id === 'acme/fp8-70b-fp8')
    && sameVendorRanked.findIndex(entry => entry.id === 'acme/fp8-70b-fp8') < sameVendorRanked.findIndex(entry => entry.id === 'acme/int4-70b-int4'), '2-12 native > FP8 > INT4')
  ok(sameVendorRanked.findIndex(entry => entry.id === 'acme/known-120b') < sameVendorRanked.findIndex(entry => entry.id === 'acme/unknown-xxl'), '2-13 参数未知的模型排在本层末尾（不抢第一）')

  const now = Date.now()
  const t4 = api.buildPool({
    data: [model('acme/slow-a'), model('acme/fast-b')],
  }, fixtureConfig).models
  const historyA = [
    { ts: now - 3_600_000, modelId: 'acme/slow-a', ok: true, ttft_ms: 900, tps: 10 },
    { ts: now - 3_500_000, modelId: 'acme/slow-a', ok: true, ttft_ms: 950, tps: 11 },
    { ts: now - 3_400_000, modelId: 'acme/slow-a', ok: true, ttft_ms: 850, tps: 12 },
  ]
  const historyB = [
    { ts: now - 3_600_000, modelId: 'acme/fast-b', ok: true, ttft_ms: 120, tps: 80 },
    { ts: now - 3_500_000, modelId: 'acme/fast-b', ok: true, ttft_ms: 130, tps: 82 },
    { ts: now - 3_400_000, modelId: 'acme/fast-b', ok: true, ttft_ms: 110, tps: 79 },
  ]
  const t4Ranked = api.rankPool(t4, fixtureConfig, [...historyA, ...historyB], now)
  ok(t4Ranked[0].id === 'acme/fast-b', '2-14 同层平手时 T4 实测（TTFT）生效')
  const unhealthy = api.rankPool(t4, { ...fixtureConfig, minProbeSamples: 3 }, [
    { ts: now - 1000, modelId: 'acme/slow-a', ok: false, ttft_ms: null, tps: null },
    { ts: now - 900, modelId: 'acme/slow-a', ok: false, ttft_ms: null, tps: null },
    { ts: now - 800, modelId: 'acme/slow-a', ok: false, ttft_ms: null, tps: null },
  ], now)
  ok(unhealthy.find(entry => entry.id === 'acme/slow-a').mainEligible === false, '2-15 7 日成功率 <80% 且样本够 → 只进备选链')

  section('3. 切换层（#97）')
  {
    const home = makeHome(base, 'switch')
    const paths = api.storagePaths(home)
    await api.savePool(paths, catalog, fixtureConfig)
    const { ctx, tools, agents, listeners } = makeCtx()
    api.apply(ctx, { enabled: true })
    const agent = makeAgent(agents, 'session-live')
    const switchTool = tools.get('free_api_switch')
    const statusTool = tools.get('free_api_status')
    const offTool = tools.get('free_api_off')
    const switchResult = await switchTool.execute({ rank: 1 }, { agent })
    ok(switchResult.after.model === expectedRanking[0] && switchResult.before.model === 'deepseek-flash', '3-1 切到排名第 1，返回前后选择')
    ok(agent.selection.model === expectedRanking[0] && agent.selection.provider === 'openrouter', '3-2 agent.model.select 走 openrouter 路由')
    ok(undefinedPaths(switchResult).length === 0, '3-3 switch 输出是无损 JSON')
    const state = readJson(paths.state)
    ok(state.sessions['session-live'].baseline.model === 'deepseek-flash', '3-4 原模型快照写入插件状态文件')
    const status = await statusTool.execute({}, { agent })
    ok(status.freeMode === true && status.live === true && status.alternatives.length === 5, '3-5 status 报告免费模式与剩余备选')
    ok(undefinedPaths(status).length === 0, '3-6 status 输出是无损 JSON')
    const offResult = await offTool.execute({}, { agent })
    ok(offResult.restored === true && agent.selection.model === 'deepseek-flash', '3-7 off 精确还原切换前模型')
    ok(!existsSync(paths.state) || readJson(paths.state).sessions['session-live'] === undefined, '3-8 off 清除免费标记')

    await switchTool.execute({ modelId: expectedRanking[2] }, { agent })
    ok(agent.selection.model === expectedRanking[2], '3-9 支持按指定 modelId 切换')
    agent.model.select({ provider: 'manual', model: 'user-picked' })
    const manualOff = await offTool.execute({}, { agent })
    ok(manualOff.restored === false && agent.selection.model === 'user-picked', '3-10 用户手动改过模型后 off 不覆盖新选择')
    ok(manualOff.reason.includes('不覆盖'), '3-11 不覆盖时给出可读原因')

    let missingError = ''
    try {
      await switchTool.execute({ sessionId: 'session-not-running' }, { agent })
    } catch (error) {
      missingError = error.message
    }
    ok(missingError.includes('未运行') && missingError.includes('live session'), '3-12 不存在的 sessionId 报可读错误、不抛栈')
    ok(listeners.length === 1, '3-13 只安装一个 llm/stream 降级监听器')
  }

  {
    const home = makeHome(base, 'disabled')
    const paths = api.storagePaths(home)
    await api.savePool(paths, catalog, fixtureConfig)
    const { ctx, tools, agents } = makeCtx()
    api.apply(ctx, { enabled: false })
    const agent = makeAgent(agents, 'session-disabled')
    let message = ''
    try {
      await tools.get('free_api_switch').execute({ rank: 1 }, { agent })
    } catch (error) {
      message = error.message
    }
    ok(message.includes('未启用'), '3-14 enabled=false 时 switch 拒绝并提示去设置页打开')
    const status = await tools.get('free_api_status').execute({}, { agent })
    ok(status.enabled === false && status.freeMode === false, '3-15 disabled 时 status 仍可读')
  }

  {
    const home = makeHome(base, 'neverpaid')
    const paths = api.storagePaths(home)
    const tampered = { ...built, models: [...built.models, { ...built.models[0], id: 'acme/sneaky-paid', pricing: { prompt: 1, completion: 1 } }] }
    await api.savePool(paths, catalog, fixtureConfig)
    await import('node:fs/promises').then(fs => fs.writeFile(paths.pool, JSON.stringify({ ...tampered, fetchedAt: new Date().toISOString(), catalogVersion: 'tampered', catalogSize: 1 })))
    const { ctx, tools, agents } = makeCtx()
    api.apply(ctx, { enabled: true })
    const agent = makeAgent(agents, 'session-paid')
    let message = ''
    try {
      await tools.get('free_api_switch').execute({ modelId: 'acme/sneaky-paid' }, { agent })
    } catch (error) {
      message = error.message
    }
    ok(message.includes('neverPaid'), '3-16 人为塞进池子的付费模型仍被 neverPaid 拒绝')
  }

  {
    const home = makeHome(base, 'catalog-guard')
    const paths = api.storagePaths(home)
    await api.savePool(paths, catalog, fixtureConfig)
    const made = makeCtx()
    made.ctx.llm.isModelInCatalog = async (_provider, id) => id !== expectedRanking[0]
    api.apply(made.ctx, { enabled: true })
    const agent = makeAgent(made.agents, 'session-catalog')
    const result = await made.tools.get('free_api_switch').execute({ rank: 1 }, { agent })
    ok(result.after.model === expectedRanking[1] && result.skipped[0].id === expectedRanking[0], '3-17 provider 目录不认识的模型被跳过，切到下一只可用免费模型')
    let message = ''
    try {
      await made.tools.get('free_api_switch').execute({ modelId: expectedRanking[0] }, { agent })
    } catch (error) {
      message = error.message
    }
    ok(message.includes('模型目录'), '3-18 显式指定 provider 目录外的模型时报可读错误')

    // agent/error 兜底：模型切换压缩失败（发生在 llm/stream 之前）也切下一只。
    const handlers = made.handlers.get('agent/error') ?? []
    ok(handlers.length === 1, '3-19 安装 agent/error 兜底监听器')
    made.ctx.llm.isModelInCatalog = async () => true
    handlers[0]({ agent, error: { code: 'SOMETHING_ELSE' } })
    await new Promise(resolve => setTimeout(resolve, 50))
    ok(agent.selection.model === expectedRanking[1], '3-20 非模型切换类错误不触发换模型')
    handlers[0]({ agent, error: { code: 'MODEL_SWITCH_COMPACTION_FAILED' } })
    await new Promise(resolve => setTimeout(resolve, 100))
    ok(agent.selection.model === expectedRanking[2], '3-21 模型切换压缩失败后自动切到下一只免费模型')
    ok(readJson(paths.state).sessions['session-catalog'].free.model === expectedRanking[2], '3-22 兜底切换同步状态文件')
  }

  section('4. 探测层（#98）')
  {
    const home = makeHome(base, 'probe')
    const paths = api.storagePaths(home)
    const config = api.normalizeConfig({ probeLimit: 8, probeConcurrency: 2 })
    const one = await api.probeOne(built.models[0], config, 'dummy-key', { fetchImpl: fakeFetch(SUCCESS_EVENTS) })
    ok(one.ok === true && typeof one.ttft_ms === 'number' && one.ttft_ms >= 0 && typeof one.tps === 'number' && one.cost === 0, '4-1 200 探测记录 TTFT/tps/cost=0')
    ok(one.status === 200 && one.error === null, '4-2 成功记录的 status/error 字段完整')
    const rateLimited = await api.probeOne(built.models[0], config, 'dummy-key', { fetchImpl: fakeFetch([], { status: 429, bodyText: 'rate limited' }) })
    ok(rateLimited.ok === false && rateLimited.status === 429 && rateLimited.error.includes('429'), '4-3 429 记录为 ok:false 而不是异常退出')
    const timedOut = await api.probeOne(built.models[0], api.normalizeConfig({ probeTimeoutMs: 20 }), 'dummy-key', {
      fetchImpl: async (_url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')))
        setTimeout(() => resolve({ ok: true, status: 200, body: sseStream([]), text: async () => '' }), 200)
      }),
    })
    ok(timedOut.ok === false && timedOut.error.includes('超时'), '4-4 超时记录为可读失败')
    const empty = await api.probeOne(built.models[0], config, 'dummy-key', { fetchImpl: fakeFetch([
      'data: {"choices":[{"delta":{}}],"usage":{"completion_tokens":3}}\n\n',
      'data: [DONE]\n\n',
    ]) })
    ok(empty.ok === true && empty.empty === true, '4-5 200 空内容记为存活（思考型模型不误判）')

    const many = Array.from({ length: 10 }, (_, index) => api.normalizeModel(model(`acme/probe-${index}-7b`)))
    let active = 0
    let maxActive = 0
    const budgetFetch = async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 20))
      active -= 1
      return { ok: true, status: 200, body: sseStream(SUCCESS_EVENTS), text: async () => '' }
    }
    const probeCtx = { get: name => (name === 'credentials' ? { resolve: async () => ({ value: 'dummy-key' }) } : undefined) }
    const run = await api.runProbeRound(probeCtx, config, paths, many, { limit: 50, reuseCached: false, fetchImpl: budgetFetch, now })
    ok(run.requests === 8 && run.results.length === 8, `4-6 请求硬预算 ≤8（实际 ${run.requests}）`)
    ok(maxActive <= 2, `4-7 并发 ≤2（实测峰值 ${maxActive}）`)
    ok(run.results.every(record => record.modelId.endsWith('7b')), '4-8 探测结果全部来自免费候选')
    const cached = await api.runProbeRound(probeCtx, config, paths, many, { limit: 8, reuseCached: true, fetchImpl: budgetFetch, now: now + 1000 })
    ok(cached.requests === 0 && cached.cached === 8, '4-9 6h 缓存命中不再发请求')
    const forced = await api.runProbeRound(probeCtx, config, paths, many.slice(0, 2), { limit: 2, reuseCached: false, fetchImpl: budgetFetch, now: now + 2000 })
    ok(forced.requests === 2 && forced.cached === 0, '4-10 reuseCached:false 强制重打')

    const oldRecord = { ts: now - 40 * 24 * 60 * 60 * 1000, modelId: 'acme/old', ok: true, ttft_ms: 1, tps: 1, status: 200, error: null }
    const { appendFile } = await import('node:fs/promises')
    await appendFile(paths.probeHistory, `${JSON.stringify(oldRecord)}\n`, 'utf8')
    await api.runProbeRound(probeCtx, config, paths, many.slice(0, 1), { limit: 1, reuseCached: false, fetchImpl: budgetFetch, now: now + 3000 })
    ok(!readFileSync(paths.probeHistory, 'utf8').includes('acme/old'), '4-11 30 天前的历史自动裁剪')
  }

  section('5. 降级层（#99）')
  {
    const home = makeHome(base, 'fallback')
    const paths = api.storagePaths(home)
    await api.savePool(paths, catalog, fixtureConfig)
    const { ctx: ctx2, tools: tools2, listeners: listeners2, agents: agents2 } = makeCtx()
    api.apply(ctx2, { enabled: true })
    const agent2 = makeAgent(agents2, 'session-fallback')
    await tools2.get('free_api_switch').execute({ rank: 1 }, { agent: agent2 })
    const streamHandler = listeners2[0]
    const stateAfterSwitch = readJson(paths.state).sessions['session-fallback']
    const options = { provider: 'openrouter', model: stateAfterSwitch.free.model, sessionId: 'session-fallback', messages: [] }
    ctx2.llm.stream = async function* () {
      yield { type: 'text-delta', index: 0, text: 'recovered' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const failedNext = async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '429 rate limited', code: 'RATE_LIMIT' } } }
    }
    const chunks = await collect(streamHandler(options, failedNext))
    const finishes = chunks.filter(chunk => chunk.type === 'finish')
    ok(finishes.length === 1 && finishes[0].reason.kind === 'stop', '5-1 失败一次后切下一只并只交付一个成功 finish（无重复 finish）')
    ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'recovered'), '5-2 重试成功的内容正常流式返回')
    ok(agent2.selection.model === expectedRanking[1], '5-3 降级选择写回 agent.model.select（第 2 名）')
    ok(readJson(paths.state).sessions['session-fallback'].free.model === expectedRanking[1], '5-4 降级后的免费标记同步到状态文件')

    // 已输出内容后失败：不再重试（避免两段回答拼接）。
    const home2 = makeHome(base, 'fallback-emitted')
    const paths2 = api.storagePaths(home2)
    await api.savePool(paths2, catalog, fixtureConfig)
    const made2 = makeCtx()
    api.apply(made2.ctx, { enabled: true })
    const agent3 = makeAgent(made2.agents, 'session-emitted')
    await made2.tools.get('free_api_switch').execute({ rank: 1 }, { agent: agent3 })
    const free3 = readJson(paths2.state).sessions['session-emitted'].free.model
    made2.ctx.llm.stream = async function* () { throw new Error('should not retry after emitted content') }
    const emittedChunks = await collect(made2.listeners[0](
      { provider: 'openrouter', model: free3, sessionId: 'session-emitted', messages: [] },
      async function* () {
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream reset' } } }
      },
    ))
    ok(emittedChunks.filter(chunk => chunk.type === 'finish').length === 1
      && emittedChunks.find(chunk => chunk.type === 'finish').reason.kind === 'error', '5-5 已输出内容后失败不重试，原样交还错误')
    ok(agent3.selection.model === free3, '5-6 已输出内容后失败不切换模型')

    // 连续 3 次失败 → 自动 off 并回滚。
    const home3 = makeHome(base, 'fallback-autoff')
    const paths3 = api.storagePaths(home3)
    await api.savePool(paths3, catalog, fixtureConfig)
    const made3 = makeCtx()
    api.apply(made3.ctx, { enabled: true })
    const agent4 = makeAgent(made3.agents, 'session-autoff')
    await made3.tools.get('free_api_switch').execute({ rank: 1 }, { agent: agent4 })
    made3.ctx.llm.stream = async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }
    }
    for (let round = 0; round < 3; round += 1) {
      const current = readJson(paths3.state).sessions['session-autoff'].free.model
      const next = async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }
      }
      await collect(made3.listeners[0](
        { provider: 'openrouter', model: current, sessionId: 'session-autoff', messages: [] },
        next,
      ))
    }
    const finalState = readJson(paths3.state)
    ok(finalState.sessions['session-autoff'] === undefined, '5-7 连续 3 次失败自动关闭（状态清除）')
    ok(agent4.selection.model === 'deepseek-flash', '5-8 自动关闭时切回原模型')
    ok(typeof finalState.lastAutoOff?.reason === 'string' && finalState.lastAutoOff.reason.length > 0, '5-9 自关留下可读原因')
  }

  section('6. 交付层（#100）：install.ps1')
  if (skipInstall) {
    console.log('  SKIP - --no-install')
  } else {
    const powerShell = findPowerShell()
    if (powerShell === null) {
      console.log('  SKIP - 本机没有 pwsh/powershell；安装器测试留待 Windows 或安装 PowerShell 后运行')
    } else {
      const home = mkdtempSync(join(base, 'install-home-'))
      mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
      const patch = join(home, 'profiles', 'web', 'cordis.patch.yml')
      writeFileSync(patch, '[]\n', 'utf8')
      const run = args => spawnSync(powerShell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installer, '-ProfileName', 'web', ...args], {
        env: { ...process.env, DSH_HOME: home },
        encoding: 'utf8',
        windowsHide: true,
      })
      const first = run([])
      ok(first.status === 0, `6-1 install.ps1 退出码 0（${(first.stderr ?? '').slice(0, 200)}）`)
      const patchText = readFileSync(patch, 'utf8')
      ok(existsSync(join(home, 'profiles', 'web', 'plugins', 'free-api', 'index.js')), '6-2 载荷复制到 profile')
      ok(patchText.includes('# --- dsh-free-api: free-api (native dsh) ---') && patchText.includes("id: tool-free-api"), '6-3 patch 节头与 tool id 正确')
      ok(patchText.includes('enabled: false'), '6-4 安装后默认 enabled: false')
      ok((patchText.match(/tool-free-api/g) ?? []).length === 1, '6-5 首次安装只有一条 tool-free-api')
      const validate1 = spawnSync(process.execPath, [validator, patch], { encoding: 'utf8' })
      ok(validate1.status === 0, `6-6 patch 结构校验通过（${(validate1.stderr ?? '').slice(0, 200)}）`)
      const second = run([])
      const patchText2 = readFileSync(patch, 'utf8')
      ok(second.status === 0 && (patchText2.match(/tool-free-api/g) ?? []).length === 1, '6-7 重复安装幂等（仍只有一条）')
      const unknown = run(['-Only', 'nope'])
      ok(unknown.status !== 0, '6-8 -Only 未知服务报错')
      // 模拟设置页写出的 override，再卸载。
      writeFileSync(patch, `${patchText2.trimEnd()}\n\n- id: tool-free-api\n  config:\n    enabled: true\n`, 'utf8')
      const uninstall = run(['-Uninstall'])
      const after = readFileSync(patch, 'utf8')
      ok(uninstall.status === 0, '6-9 -Uninstall 退出码 0')
      ok(!existsSync(join(home, 'profiles', 'web', 'plugins', 'free-api')), '6-10 -Uninstall 删除载荷')
      ok(!after.includes('tool-free-api') && !after.includes('dsh-free-api'), '6-11 -Uninstall 后 patch 无残留（含设置页 override）')
      const validate2 = spawnSync(process.execPath, [validator, patch], { encoding: 'utf8' })
      ok(validate2.status === 0, `6-12 卸载后 patch 仍可解析（${(validate2.stderr ?? '').slice(0, 200)}）`)
    }
  }

  section('7. 真机（真实 OpenRouter）')
  if (offline) {
    console.log('  SKIP - --offline')
  } else {
    const key = resolveLiveKey()
    if (key === null) {
      console.log('  SKIP - 没有 OPENROUTER_API_KEY（env 或 $DSH_HOME/.credentials.yaml）')
    } else {
      try {
        const liveCatalog = await api.fetchCatalog(fixtureConfig, key)
        const livePool = api.buildPool(liveCatalog, fixtureConfig)
        ok(livePool.models.length === 11, `7-1 真实目录免费池 11 只（实际 ${livePool.models.length}）`)
        const liveRanked = api.rankPool(livePool.models, fixtureConfig, [])
        ok(liveRanked[0].id === expectedRanking[0], `7-2 真实排名第 1 = ${liveRanked[0].id}`)
        ok(JSON.stringify(liveRanked.slice(0, 4).map(entry => entry.id)) === JSON.stringify(expectedRanking.slice(0, 4)), '7-3 真实排名前 4 与快照一致')
        const probeModels = liveRanked.slice(0, 2)
        const started = Date.now()
        const runOne = await api.probeOne(probeModels[0], fixtureConfig, key)
        const runTwo = await api.probeOne(probeModels[1], fixtureConfig, key)
        ok([runOne, runTwo].every(record => typeof record.status === 'number' && record.status > 0), `7-4 真实探测 2 只均返回可读状态（${runOne.status}/${runTwo.status}，${Date.now() - started}ms）`)
        ok(runOne.ok === true || runOne.ok === false, '7-5 真实探测结果 ok 字段为布尔（429 也是正常记录）')
        ok(runOne.cost === null || runOne.cost === 0, `7-6 免费模型响应 cost=0（${runOne.cost}）`)
        console.log(`       ${probeModels[0].id}: ok=${runOne.ok} status=${runOne.status} ttft=${runOne.ttft_ms}ms tps=${runOne.tps} cost=${runOne.cost}`)
        console.log(`       ${probeModels[1].id}: ok=${runTwo.ok} status=${runTwo.status} ttft=${runTwo.ttft_ms}ms tps=${runTwo.tps} cost=${runTwo.cost}`)
      } catch (error) {
        ok(false, `7-x 真实 OpenRouter 验证异常: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  rmSync(base, { recursive: true, force: true })
  console.log(`\n结果：${passed} 通过，${failures} 失败`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch(error => {
  console.error('verify-free-api 异常:', error)
  process.exit(1)
})
