/** Session rotation and model/preset mapping (issue #73). No network. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { SessionBridge, sessionIdFor } from '../src/bridge/index.mjs'
import { AutoNewManager, DAY_MS } from '../src/autonew.mjs'
import { CommandRouter, formatNewSessionNotice } from '../src/commands.mjs'
import { DEFAULT_PRESET_ID } from '../src/preset.mjs'
import {
  FakeContext,
  collectEvents,
  makeTempDir,
  removeTempDir,
} from './bridge-helpers.mjs'

const PEER = 'acct-1:o9cq...@im.wechat'

function fakeTimers() {
  return {
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  }
}

async function makeBridge(t, options = {}) {
  const dir = options.dir ?? (await makeTempDir())
  const ctx = options.ctx ?? new FakeContext()
  const bridge = new SessionBridge({
    ctx,
    stateFile: options.stateFile ?? join(dir, 'weixin', 'state.json'),
    cwd: options.cwd ?? join(dir, 'workspace'),
    presetId: options.presetId ?? DEFAULT_PRESET_ID,
    ...(options.now ? { now: options.now } : {}),
    ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    ...(options.agentOptions ? { agentOptions: options.agentOptions } : {}),
    ...fakeTimers(),
  })
  t.after(async () => {
    await bridge.close()
    if (options.dir === undefined) await removeTempDir(dir)
  })
  return { bridge, ctx, dir }
}

test('rotate moves the mapping, keeps the old session, and does not dispose inline', async (t) => {
  const { bridge, ctx } = await makeBridge(t)
  const events = collectEvents(bridge, ['session-rotated'])
  const first = await bridge.deliver(PEER, { text: 'one', messageId: 'm1' })
  const oldAgent = ctx.liveAgents.get(first.sessionId)
  assert.ok(oldAgent)

  const rotated = await bridge.rotate(PEER, { reason: 'manual' })
  assert.deepEqual(rotated, {
    peer: PEER,
    oldSessionId: first.sessionId,
    newSessionId: sessionIdFor(PEER, 1),
    generation: 1,
    reason: 'manual',
  })
  assert.equal(oldAgent.disposed, false, 'rotate must not dispose the old agent')
  assert.ok(ctx.sessions.has(first.sessionId), 'the old session log stays')

  const state = await bridge.state(PEER)
  assert.equal(state.sessionId, sessionIdFor(PEER, 1))
  assert.equal(state.generation, 1)
  assert.equal(state.turns, 0)
  assert.equal(state.pending, true)
  assert.deepEqual(events, [
    {
      name: 'session-rotated',
      payload: {
        peer: PEER,
        oldSessionId: first.sessionId,
        newSessionId: sessionIdFor(PEER, 1),
        reason: 'manual',
      },
    },
  ])

  // The next message creates the new generation instead of resuming.
  const second = await bridge.deliver(PEER, { text: 'two', messageId: 'm2' })
  assert.equal(second.sessionId, sessionIdFor(PEER, 1))
  assert.equal(ctx.createCalls.length, 2)
  assert.equal(ctx.resumeCalls.length, 0)
  assert.notEqual(ctx.liveAgents.get(second.sessionId), oldAgent)
  assert.ok(ctx.sessions.has(first.sessionId))
  assert.equal((await bridge.state(PEER)).pending, undefined)
})

test('a rotated agent is reaped by the idle sweep, not by rotate', async (t) => {
  let now = 1_000
  const { bridge, ctx } = await makeBridge(t, { now: () => now, idleTimeoutMs: 1_000 })
  const first = await bridge.deliver(PEER, { text: 'one' })
  const oldAgent = ctx.liveAgents.get(first.sessionId)

  await bridge.rotate(PEER, { reason: 'auto-new' })
  assert.equal(oldAgent.disposed, false)
  // Auto-new runs after a settled turn; the retired agent is idle.
  oldAgent.finishTurn()
  assert.deepEqual(await bridge.sweepIdle(), [])

  now = 2_500
  const reaped = await bridge.sweepIdle()
  assert.equal(oldAgent.disposed, true)
  assert.deepEqual(reaped, [PEER])
})

test('rotate without a mapping is a no-op', async (t) => {
  const { bridge, ctx } = await makeBridge(t)
  assert.equal(await bridge.rotate(PEER), null)
  assert.equal(await bridge.state(PEER), null)
  assert.equal(ctx.createCalls.length, 0)
})

test('setPreset applies to the next fresh session, not the current one', async (t) => {
  const { bridge, ctx } = await makeBridge(t)
  const first = await bridge.deliver(PEER, { text: 'one' })

  await bridge.setPreset(PEER, 'minimal')
  assert.equal((await bridge.state(PEER)).presetId, 'minimal')
  assert.equal(ctx.sessions.get(first.sessionId).presetId, 'standard')

  await bridge.rotate(PEER, { reason: 'manual' })
  const second = await bridge.deliver(PEER, { text: 'two' })
  assert.equal(ctx.createCalls.at(-1).meta.agentPreset, 'minimal')
  assert.equal(ctx.sessions.get(second.sessionId).presetId, 'minimal')
})

test('setModel updates a live agent and survives a bridge restart', async (t) => {
  const dir = await makeTempDir()
  const ctx = new FakeContext()
  const agentOptions = { provider: 'deepseek', model: 'deepseek-chat' }
  const first = await makeBridge(t, { dir, ctx, agentOptions })
  const created = await first.bridge.deliver(PEER, { text: 'one' })

  const selections = []
  const liveAgent = ctx.liveAgents.get(created.sessionId)
  liveAgent.model = {
    current: () => ({ ...agentOptions }),
    select: async (selection) => {
      selections.push(selection)
    },
  }
  await first.bridge.setModel(PEER, 'deepseek-reasoner')
  assert.deepEqual(selections, [{ provider: 'deepseek', model: 'deepseek-reasoner' }])
  assert.equal((await first.bridge.state(PEER)).model, 'deepseek-reasoner')
  assert.equal(liveAgent.disposed, false)
  await first.bridge.close()

  t.after(async () => {
    await removeTempDir(dir)
  })
  const second = await makeBridge(t, { dir, ctx, agentOptions })
  const resumed = await second.bridge.deliver(PEER, { text: 'two' })
  assert.equal(resumed.sessionId, created.sessionId)
  assert.equal(ctx.resumeCalls.at(-1).agentOptions.model, 'deepseek-reasoner')
})

test('setModel and setPreset require an existing session', async (t) => {
  const { bridge } = await makeBridge(t)
  await assert.rejects(() => bridge.setModel(PEER, 'x'), /before the peer has a session/)
  await assert.rejects(() => bridge.setPreset(PEER, 'x'), /before the peer has a session/)
  await assert.rejects(() => bridge.setModel(PEER, ''), /non-empty model id/)

  // Clearing needs an existing mapping: `/preset reset` removes the override.
  await bridge.deliver(PEER, { text: 'hello' })
  await bridge.setPreset(PEER, 'minimal')
  const cleared = await bridge.setPreset(PEER, '  ')
  assert.equal(cleared.presetId, undefined)
})

test('a peer preset override survives a bridge restart (issue #93)', async (t) => {
  const dir = await makeTempDir()
  const ctx = new FakeContext()
  const first = await makeBridge(t, { dir, ctx })
  const created = await first.bridge.deliver(PEER, { text: 'one' })
  await first.bridge.setPreset(PEER, 'minimal')
  await first.bridge.close()

  t.after(async () => {
    await removeTempDir(dir)
  })
  const second = await makeBridge(t, { dir, ctx })
  const resumed = await second.bridge.deliver(PEER, { text: 'two' })
  assert.equal(resumed.sessionId, created.sessionId)
  const state = await second.bridge.state(PEER)
  // The running session keeps its own recorded preset …
  assert.equal(state.sessionPreset, 'standard')
  // … and the peer's choice for the next session is not rewritten by the resume.
  assert.equal(state.presetId, 'minimal')

  await second.bridge.rotate(PEER, { reason: 'manual' })
  assert.equal((await second.bridge.state(PEER)).sessionPreset, undefined)
  const fresh = await second.bridge.deliver(PEER, { text: 'three' })
  assert.notEqual(fresh.sessionId, resumed.sessionId)
  assert.equal(ctx.createCalls.at(-1).meta.agentPreset, 'minimal')
})

test('/preset reset survives a restart and follows the configured default', async (t) => {
  const dir = await makeTempDir()
  const ctx = new FakeContext()
  const first = await makeBridge(t, { dir, ctx })
  await first.bridge.deliver(PEER, { text: 'one' })
  await first.bridge.setPreset(PEER, 'minimal')
  await first.bridge.setPreset(PEER, '')
  await first.bridge.close()

  t.after(async () => {
    await removeTempDir(dir)
  })
  const second = await makeBridge(t, { dir, ctx, presetId: 'weixin' })
  await second.bridge.deliver(PEER, { text: 'two' })
  assert.equal((await second.bridge.state(PEER)).sessionPreset, 'standard')

  await second.bridge.rotate(PEER, { reason: 'manual' })
  await second.bridge.deliver(PEER, { text: 'three' })
  assert.equal(ctx.createCalls.at(-1).meta.agentPreset, 'weixin')
  assert.equal(ctx.mounts.at(-1).presetId, 'weixin')
})

test('/new and auto-new share the same mapping rotation seam', async (t) => {
  let now = 10_000
  const { bridge, ctx } = await makeBridge(t, { now: () => now, idleTimeoutMs: 1_000 })
  const sent = []
  const sender = {
    async sendText(peer, text) {
      sent.push({ peer, text })
    },
  }
  const router = new CommandRouter({ isOwner: () => true })
  const manager = new AutoNewManager({
    sessions: {
      state: (peer) => bridge.state(peer),
      rotate: (peer, options) => bridge.rotate(peer, options),
    },
    sender,
    now: () => now,
  })

  const first = await bridge.deliver(PEER, { text: 'one' })
  const outcome = await router.handle({ peer: PEER, fromUserId: 'owner', text: '/new' })
  assert.equal(outcome.action, 'session/new')
  const rotated = await bridge.rotate(PEER, { reason: 'manual' })
  await sender.sendText(PEER, formatNewSessionNotice(rotated))
  const second = await bridge.deliver(PEER, { text: 'two' })
  assert.notEqual(second.sessionId, first.sessionId)
  assert.equal(sent.at(-1).text, `已开新会话（旧会话 ID ${first.sessionId}）`)

  // Eight quiet days: the next inbound rotates before delivery.
  now += 8 * DAY_MS
  const auto = await manager.checkBeforeDeliver(PEER)
  assert.equal(auto.rotated, true)
  assert.equal(auto.reason, 'idle')
  assert.equal(sent.at(-1).text, `已开新会话（旧会话 ID ${second.sessionId}）`)
  const third = await bridge.deliver(PEER, { text: 'three' })
  assert.equal(third.sessionId, sessionIdFor(PEER, 2))
  assert.equal(ctx.createCalls.length, 3)
  assert.ok(ctx.sessions.has(first.sessionId))
  assert.ok(ctx.sessions.has(second.sessionId))
})
