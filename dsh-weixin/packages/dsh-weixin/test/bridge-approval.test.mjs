/** Bridge ⇄ approval answerer wiring (issue #76). No network, no harness. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { SessionBridge } from '../src/bridge/index.mjs'
import { DEFAULT_PRESET_ID } from '../src/preset.mjs'
import { FakeContext, makeTempDir, removeTempDir } from './bridge-helpers.mjs'

const PEER = 'acct-1:owner@im.wechat'

function fakeTimers() {
  return {
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  }
}

function makeBridge(ctx, dir, approval) {
  return new SessionBridge({
    ctx,
    stateFile: join(dir, 'weixin', 'state.json'),
    cwd: join(dir, 'workspace'),
    presetId: DEFAULT_PRESET_ID,
    ...fakeTimers(),
    ...(approval ? { approval } : {}),
  })
}

test('the approval answerer is attached inside setup for the owning peer', async (t) => {
  const dir = await makeTempDir()
  const ctx = new FakeContext()
  const attaches = []
  const approval = {
    attach(agentCtx, agent, info) {
      attaches.push({ agentCtx, agent, info })
      return () => {}
    },
  }
  const bridge = makeBridge(ctx, dir, approval)
  t.after(async () => {
    await bridge.close()
    await removeTempDir(dir)
  })

  await bridge.deliver(PEER, { text: 'hello' })
  assert.equal(attaches.length, 1)
  const state = await bridge.state(PEER)
  assert.equal(attaches[0].info.peer, PEER)
  assert.equal(attaches[0].agent.session.id, state.sessionId)
  assert.equal(attaches[0].agentCtx.scope, state.sessionId)
  assert.equal(typeof attaches[0].info.turnOf, 'function')
  assert.equal(attaches[0].info.turnOf(), undefined)

  ctx.emitSession(attaches[0].agent, { type: 'turn/start', data: { turn: 3 } })
  assert.equal(attaches[0].info.turnOf(), 3)
  ctx.emitSession(attaches[0].agent, { type: 'turn/end', data: { turn: 3 } })
  assert.equal(attaches[0].info.turnOf(), undefined)
})

test('a resumed agent gets the answerer attached again with the same peer', async (t) => {
  const dir = await makeTempDir()
  t.after(() => removeTempDir(dir))
  const ctx = new FakeContext()
  const firstAttaches = []
  const first = makeBridge(ctx, dir, {
    attach(agentCtx, agent, info) {
      firstAttaches.push({ agentCtx, agent, info })
    },
  })

  await first.deliver(PEER, { text: 'first' })
  const state = await first.state(PEER)
  assert.equal(firstAttaches.length, 1)
  await first.close()

  const secondAttaches = []
  const second = makeBridge(ctx, dir, {
    attach(agentCtx, agent, info) {
      secondAttaches.push({ agentCtx, agent, info })
      return () => {}
    },
  })
  t.after(() => second.close())

  await second.deliver(PEER, { text: 'second' })
  assert.equal(secondAttaches.length, 1)
  assert.equal(secondAttaches[0].info.peer, PEER)
  assert.equal(secondAttaches[0].agent.session.id, state.sessionId)
  assert.equal(ctx.resumeCalls.length, 1)
})

test('an approval answerer without attach() is rejected at construction', () => {
  assert.throws(
    () => new SessionBridge({ ctx: new FakeContext(), approval: {} }),
    /options\.approval requires attach/,
  )
})

test('a failing approval registration fails the session setup', async (t) => {
  const dir = await makeTempDir()
  const ctx = new FakeContext()
  const bridge = makeBridge(ctx, dir, {
    attach() {
      throw new Error('approval seam missing')
    },
  })
  t.after(async () => {
    await bridge.close()
    await removeTempDir(dir)
  })

  await assert.rejects(bridge.deliver(PEER, { text: 'hello' }), /approval seam missing/)
})
