#!/usr/bin/env node
/**
 * Real-harness spike for the Weixin session bridge (issue #70).
 *
 * Proves the seams the bridge depends on on dsh 0.2.3-alpha.3:
 *   create -> followup -> assistant-stream -> cancel -> idle dispose -> resume
 *
 * It composes the harness in-process with a scripted fake LLM adapter, so it
 * never calls a model or the network. The harness checkout is imported by
 * absolute path because this spike lives outside its workspace.
 *
 *   DSH_HARNESS_ROOT=/path/to/deepseek-harness \
 *     node dsh-weixin/packages/dsh-weixin/spike/session-bridge.spike.mjs
 *
 * The spike is development-only and is not part of the published package.
 */

import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { SessionBridge, sessionIdFor } from '../src/bridge/index.mjs'

const harnessRoot = process.env.DSH_HARNESS_ROOT
if (!harnessRoot) {
  console.error('DSH_HARNESS_ROOT must point at a built deepseek-harness checkout')
  process.exit(2)
}

const load = async (relative) => import(pathToFileURL(join(harnessRoot, relative)).href)

const results = []
function check(name, condition, detail = '') {
  if (!condition) throw new Error(`FAIL ${name}${detail === '' ? '' : `: ${detail}`}`)
  results.push(`PASS ${name}${detail === '' ? '' : `: ${detail}`}`)
  console.log(results.at(-1))
}

function textResponse(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (char) => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function waitForEvent(bridge, name, predicate = () => true, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error(`timed out waiting for ${name}`))
    }, timeoutMs)
    const off = bridge.on(name, (payload) => {
      if (!predicate(payload)) return
      clearTimeout(timer)
      off()
      resolve(payload)
    })
  })
}

const { Context } = await load('vendor/cordis/lib/index.js')
const llm = await load('packages/llm/llm/lib/index.js')
const LlmRuntime = llm.default
const SessionStore = (await load('packages/core/session/lib/index.js')).default
const SessionProjectionRegistry = (await load('packages/session/session-projection/lib/index.js')).default
const SystemPrompt = (await load('packages/core/system-prompt/lib/index.js')).default
const ToolRuntime = (await load('packages/core/tools/lib/index.js')).default
const NativeToolRegistry = await load('packages/core/tool-registry-native/lib/index.js')
const AgentRegistry = (await load('packages/core/agent/lib/index.js')).default
const AgentPresets = (await load('packages/preset/agent-preset-registry/lib/index.js')).default
const Loader = (await load('vendor/loader/lib/index.js')).default
const Group = (await load('vendor/group/lib/index.js')).default
const JsonlSessionPersistence = await load('packages/session/session-persistence-jsonl/lib/index.js')
const AgentLoop = (await load('packages/core/agent-loop/lib/index.js')).default

class ScriptedAdapter extends llm.LlmAdapter {
  constructor(script) {
    super()
    this.script = script
    this.requests = []
  }

  async resolveModel(provider, model) {
    return { provider, id: model, name: model }
  }

  async *stream(options) {
    this.requests.push(options)
    const entry = this.script.shift()
    if (!entry) throw new Error('ScriptedAdapter: script exhausted')
    if (entry === 'hang') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial' }
      await new Promise((_resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return
    }
    yield* entry
  }
}

const root = await mkdtemp(join(tmpdir(), 'dsh-weixin-bridge-spike-'))
const persistenceDir = join(root, 'sessions')
const stateFile = join(root, 'weixin', 'state.json')
const cwd = join(root, 'weixin', 'workspace')
const adapter = new ScriptedAdapter([
  textResponse('第一回合的流式回答'),
  'hang',
  textResponse('重启后的回答'),
])

const ctx = new Context()
try {
  ctx.baseUrl = new URL(`file://${join(harnessRoot, 'packages/preset/agent-preset-registry/tests/fixtures')}/`)
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentPresets, { default: 'standard' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child) {
      yield await child.agentPresets.register({ id: 'standard', plugins: [] })
    },
  })
  await ctx.plugin(JsonlSessionPersistence, { root: persistenceDir })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)

  const peer = 'acct-spike:peer@im.wechat'
  const expectedSessionId = sessionIdFor(peer, 0)
  const bridge = new SessionBridge({
    ctx,
    stateFile,
    cwd,
    presetId: 'standard',
    agentOptions: { provider: 'mock', model: 'mock' },
    idleTimeoutMs: 30 * 60 * 1000,
    reapIntervalMs: 0,
    log: (level, message) => console.log(`bridge ${level}: ${message}`),
  })
  try {
    const deltas = []
    let firstRunId = null
    bridge.on('assistant-delta', (payload) => {
      deltas.push(payload.text)
      firstRunId ??= payload.runId
    })
    const firstIdle = waitForEvent(bridge, 'turn-idle')
    const delivered = await bridge.deliver(peer, { text: '第一问' })
    check('create session id', delivered.sessionId === expectedSessionId, delivered.sessionId)
    check(
      'preset mounted on create',
      ctx.agentPresets.composedPreset(ctx.agents.get(expectedSessionId).ctx) === 'standard',
    )
    await firstIdle
    check('followup produced streamed text', deltas.join('') === '第一回合的流式回答', deltas.join(''))
    check('turn run id is present', typeof firstRunId === 'string' && firstRunId.startsWith('run-'), firstRunId ?? '')

    const agent = ctx.agents.get(expectedSessionId)
    const started = waitForEvent(bridge, 'assistant-start')
    const hangDelivered = bridge.deliver(peer, { text: '慢慢想' })
    await started
    await hangDelivered
    check('agent is running before /stop', agent.status === 'running', agent.status)
    const stopped = await bridge.stop(peer)
    check('stop() reports a live agent', stopped === true)
    await agent.whenIdle()
    check('agent is idle after /stop', agent.status === 'idle', agent.status)

    const reaped = await bridge.sweepIdle(Date.now() + 31 * 60 * 1000)
    check('idle dispose reaps the agent', reaped.includes(peer), reaped.join(','))
    check('session mapping survives idle dispose', (await bridge.state(peer)).sessionId === expectedSessionId)
    check('live agent is gone after dispose', ctx.agents.get(expectedSessionId) === undefined)

    await bridge.close()
    const resumed = new SessionBridge({
      ctx,
      stateFile,
      cwd,
      presetId: 'standard',
      agentOptions: { provider: 'mock', model: 'mock' },
      reapIntervalMs: 0,
      log: (level, message) => console.log(`bridge ${level}: ${message}`),
    })
    try {
      const opened = waitForEvent(resumed, 'session-opened')
      const secondIdle = waitForEvent(resumed, 'turn-idle')
      const second = await resumed.deliver(peer, { text: '第二问' })
      const open = await opened
      await secondIdle
      check('restart resumes the mapped session', second.sessionId === expectedSessionId)
      check('resume reports resumed', open.resumed === true)
      check(
        'resume remounts the recorded preset',
        ctx.agentPresets.composedPreset(ctx.agents.get(expectedSessionId).ctx) === 'standard',
      )
      const session = ctx.agents.get(expectedSessionId).session
      const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      const turns = events.filter((event) => event.type === 'turn/start').length
      check('session history contains both turns', turns >= 2, String(turns))
    } finally {
      await resumed.close()
    }
  } finally {
    await bridge.close()
  }
} finally {
  await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
}

console.log(`\nspike OK (${results.length} checks)`)
