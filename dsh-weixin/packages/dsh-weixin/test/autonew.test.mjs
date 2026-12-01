/** Automatic session rotation (issue #73). No network, no harness. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AutoNewManager,
  DEFAULT_AUTO_NEW_TURNS,
  DAY_MS,
  isContextOverflowError,
  normalizeAutoNewConfig,
  rotationReason,
} from '../src/autonew.mjs'
import { NEW_SESSION_SUGGESTION } from '../src/commands.mjs'

const PEER = 'acct-1:owner@im.wechat'
const NOW = Date.UTC(2026, 11, 1, 0, 0, 0)

function stateFor(overrides = {}) {
  return {
    sessionId: 'wx-1',
    generation: 0,
    presetId: 'standard',
    model: null,
    turns: 0,
    lastActiveAt: NOW,
    ...overrides,
  }
}

function harness(initial, config = {}) {
  let current = initial ? { ...initial } : null
  const rotations = []
  const sent = []
  const audits = []
  const sessions = {
    async state() {
      return current ? { ...current } : null
    },
    async rotate(peer, options) {
      rotations.push({ peer, options })
      const old = current
      current = {
        ...current,
        sessionId: 'wx-next',
        generation: (current.generation ?? 0) + 1,
        turns: 0,
        lastActiveAt: NOW,
      }
      return {
        peer,
        oldSessionId: old.sessionId,
        newSessionId: current.sessionId,
        generation: current.generation,
        reason: options.reason,
      }
    },
  }
  const manager = new AutoNewManager({
    sessions,
    sender: {
      async sendText(peer, text) {
        sent.push({ peer, text })
      },
    },
    config,
    now: () => NOW,
    audit: (entry) => audits.push(entry),
  })
  return {
    manager,
    rotations,
    sent,
    audits,
    sessions,
    setState(patch) {
      current = { ...current, ...patch }
    },
  }
}

test('config defaults and invalid values fall back to safe limits', () => {
  assert.deepEqual(normalizeAutoNewConfig(), {
    idleDays: 7,
    maxTurns: DEFAULT_AUTO_NEW_TURNS,
    contextOverflowLimit: 3,
    contextUsageThreshold: 0.8,
  })
  assert.deepEqual(
    normalizeAutoNewConfig({ idleDays: 0, maxTurns: -1, contextOverflowLimit: 0 }),
    {
      idleDays: 7,
      maxTurns: DEFAULT_AUTO_NEW_TURNS,
      contextOverflowLimit: 3,
      contextUsageThreshold: 0.8,
    },
  )
  assert.equal(normalizeAutoNewConfig({ idleDays: 2, maxTurns: 9 }).idleDays, 2)
})

test('rotationReason reports the three 001 §4.3 triggers in order', () => {
  const options = { idleDays: 7, maxTurns: 200, contextOverflowLimit: 3, now: NOW }
  assert.equal(rotationReason({ lastActiveAt: NOW - 8 * DAY_MS, turns: 1 }, options), 'idle')
  assert.equal(rotationReason({ lastActiveAt: NOW, turns: 201 }, options), 'turns')
  assert.equal(
    rotationReason({ lastActiveAt: NOW, turns: 1, contextOverflows: 3 }, options),
    'context-overflow',
  )
  assert.equal(rotationReason({ lastActiveAt: NOW, turns: 200, contextOverflows: 2 }, options), null)
  assert.equal(rotationReason({ lastActiveAt: NOW - 7 * DAY_MS }, options), null)
})

test('an idle peer rotates before the next delivery and sends one notice', async () => {
  const { manager, rotations, sent, audits } = harness(
    stateFor({ lastActiveAt: NOW - 8 * DAY_MS, turns: 5 }),
  )
  const result = await manager.checkBeforeDeliver(PEER)
  assert.equal(result.rotated, true)
  assert.equal(result.reason, 'idle')
  assert.equal(result.oldSessionId, 'wx-1')
  assert.deepEqual(rotations, [{ peer: PEER, options: { reason: 'idle' } }])
  assert.deepEqual(sent, [{ peer: PEER, text: '已开新会话（旧会话 ID wx-1）' }])
  assert.equal(audits[0].type, 'auto-new')
  assert.equal(audits[0].reason, 'idle')
})

test('the turn limit rotates after the turn and resets the mapping', async () => {
  const { manager, rotations, sent } = harness(stateFor({ turns: 201 }))
  const result = await manager.afterTurn(PEER)
  assert.equal(result.rotated, true)
  assert.equal(result.reason, 'turns')
  assert.deepEqual(rotations, [{ peer: PEER, options: { reason: 'turns' } }])
  assert.equal(sent.length, 1)
})

test('three consecutive context overflows rotate; a success resets the streak', async () => {
  const { manager, rotations } = harness(stateFor({ turns: 2 }))

  assert.equal((await manager.afterTurn(PEER, { contextOverflows: true })).rotated, false)
  assert.equal((await manager.afterTurn(PEER, { contextOverflows: true })).rotated, false)
  assert.equal(rotations.length, 0)

  const success = await manager.afterTurn(PEER, { contextOverflows: false })
  assert.equal(success.rotated, false)

  assert.equal((await manager.afterTurn(PEER, { contextOverflows: true })).rotated, false)
  assert.equal(rotations.length, 0)
  const third = await manager.afterTurn(PEER, { contextOverflows: true })
  assert.equal(third.rotated, false)

  const fifth = await manager.afterTurn(PEER, { contextOverflows: true })
  assert.equal(fifth.rotated, true)
  assert.equal(fifth.reason, 'context-overflow')
  assert.equal(rotations.length, 1)
})

test('the overflow streak is scoped to one session id', async () => {
  const { manager, rotations, setState } = harness(stateFor({ turns: 2 }))
  await manager.afterTurn(PEER, { contextOverflows: true })
  await manager.afterTurn(PEER, { contextOverflows: true })
  // A bridge-created replacement session (resume failure) starts clean.
  setState({ sessionId: 'wx-replacement' })
  assert.equal((await manager.afterTurn(PEER, { contextOverflows: true })).rotated, false)
  assert.equal((await manager.afterTurn(PEER, { contextOverflows: true })).rotated, false)
  assert.equal(rotations.length, 0)
  const rotated = await manager.afterTurn(PEER, { contextOverflows: true })
  assert.equal(rotated.rotated, true)
  assert.equal(rotations.length, 1)
})

test('80% context usage suggests /new but does not rotate (001 §4.3)', async () => {
  const { manager, rotations } = harness(stateFor({ turns: 2 }))
  const suggestion = await manager.afterTurn(PEER, { contextUsage: 0.8 })
  assert.equal(suggestion.rotated, false)
  assert.equal(suggestion.suggestNew, true)
  assert.equal(suggestion.text, NEW_SESSION_SUGGESTION)
  assert.equal(rotations.length, 0)

  const below = await manager.afterTurn(PEER, { contextUsage: 0.79 })
  assert.equal(below.suggestNew, undefined)

  // A percentage is accepted too (the host may read it from a status view).
  const percent = await manager.afterTurn(PEER, { contextUsage: 80 })
  assert.equal(percent.suggestNew, true)
  assert.equal(rotations.length, 0)
})

test('no mapping means no rotation and no notice', async () => {
  const { manager, rotations, sent } = harness(null)
  assert.deepEqual(await manager.checkBeforeDeliver(PEER), {
    rotated: false,
    reason: null,
    state: null,
  })
  assert.deepEqual(await manager.afterTurn(PEER), { rotated: false, reason: null, state: null })
  assert.equal(rotations.length, 0)
  assert.equal(sent.length, 0)
})

test('the manager only calls the mapping seam and the sender — never dispose', async () => {
  const calls = []
  const sessions = {
    async state() {
      return stateFor({ lastActiveAt: NOW - 8 * DAY_MS })
    },
    async rotate(peer, options) {
      calls.push({ peer, options })
      return { oldSessionId: 'wx-1', newSessionId: 'wx-2' }
    },
  }
  const manager = new AutoNewManager({ sessions, config: {}, now: () => NOW })
  const result = await manager.checkBeforeDeliver(PEER)
  assert.equal(result.rotated, true)
  assert.equal(result.sent, false)
  assert.deepEqual(calls, [{ peer: PEER, options: { reason: 'idle' } }])
})

test('a sender failure does not lose the rotation result', async () => {
  const sessions = {
    async state() {
      return stateFor({ lastActiveAt: NOW - 8 * DAY_MS })
    },
    async rotate() {
      return { oldSessionId: 'wx-1', newSessionId: 'wx-2' }
    },
  }
  const manager = new AutoNewManager({
    sessions,
    sender: {
      async sendText() {
        throw new Error('outbound queue closed')
      },
    },
    now: () => NOW,
  })
  const result = await manager.checkBeforeDeliver(PEER)
  assert.equal(result.rotated, true)
  assert.equal(result.notice, '已开新会话（旧会话 ID wx-1）')
  assert.equal(result.sent, false)
})

test('isContextOverflowError recognizes common provider wordings', () => {
  assert.equal(isContextOverflowError(new Error('context length exceeded')), true)
  assert.equal(isContextOverflowError({ code: 'CONTEXT_OVERFLOW' }), true)
  assert.equal(isContextOverflowError(new Error('rate limit exceeded')), false)
  assert.equal(isContextOverflowError(undefined), false)
})
