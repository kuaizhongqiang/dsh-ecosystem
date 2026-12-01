/** Owner approval answerer (issue #76). No network, no harness. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ApprovalAnswerer,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_MAX_REASON_CHARS,
  TIMEOUT_CANCEL_TEXT,
  defaultAuditFile,
  formatApprovalMessage,
  normalizeApprovalCode,
  redactApprovalText,
} from '../src/approval.mjs'

const PEER = 'acct-1:owner@im.wechat'
const OWNER = 'owner@im.wechat'
const NOW = Date.UTC(2026, 11, 1, 0, 0, 0)

function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

function fakeClock(initial = NOW) {
  let now = initial
  let nextId = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      nextId += 1
      timers.set(nextId, { fn, at: now + ms })
      return nextId
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    advance(ms) {
      now += ms
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id)
          timer.fn()
        }
      }
    },
    get size() {
      return timers.size
    },
  }
}

function fakeAgentContext() {
  const listeners = new Map()
  return {
    on(name, handler) {
      const list = listeners.get(name) ?? []
      list.push(handler)
      listeners.set(name, list)
      return () => {
        const current = listeners.get(name) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    listenerCount(name) {
      return (listeners.get(name) ?? []).length
    },
    async request(req, next = async () => 'unavailable') {
      const handler = (listeners.get('approval/request') ?? [])[0]
      if (!handler) throw new Error('no approval/request listener')
      return handler(req, next)
    },
  }
}

function makeHarness(options = {}) {
  const clock = options.clock ?? fakeClock()
  const sent = []
  const audits = []
  const cancels = []
  const codes = options.codes ?? ['123456', '654321', '111111', '222222']
  let codeIndex = 0
  let turn = options.turn ?? 1
  const agent = {
    session: { id: 'wx-session-1' },
    cancelCalls: [],
    cancel(cause, cancelOptions) {
      this.cancelCalls.push({ cause, options: cancelOptions })
    },
  }
  const answerer = new ApprovalAnswerer({
    send: async (peer, text) => {
      sent.push({ peer, text })
      return options.sendResult ?? { ok: true, messageId: 'msg-1' }
    },
    isOwner: options.isOwner ?? ((peer, fromUserId) => fromUserId === OWNER),
    timeoutMs: options.timeoutMs,
    maxAsksPerTurn: options.maxAsksPerTurn,
    maxConsecutiveTimeouts: options.maxConsecutiveTimeouts,
    maxReasonChars: options.maxReasonChars,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    codeFactory: () => codes[codeIndex++ % codes.length],
    turnOf: () => turn,
    ...(options.defaultCancel
      ? {}
      : {
          cancelTurn: async (cancelledAgent, info) => {
            cancels.push({ agent: cancelledAgent, info })
            cancelledAgent.cancel({ kind: 'user' })
          },
        }),
    audit: (entry) => audits.push(entry),
    ...(options.log ? { log: options.log } : {}),
  })
  const ctx = fakeAgentContext()
  answerer.attach(ctx, agent, { peer: PEER })
  return {
    answerer,
    agent,
    audits,
    cancels,
    clock,
    codes,
    ctx,
    sent,
    setTurn(value) {
      turn = value
    },
  }
}

function approvalRequest(overrides = {}) {
  return {
    agent: undefined,
    toolName: 'terminal_shell',
    callId: 'call-1',
    reason: 'run a command that needs confirmation',
    ...overrides,
  }
}

test('timeout rejects the ask and clears the pending code', async () => {
  const h = makeHarness()
  const req = approvalRequest({ agent: h.agent })
  const promise = h.ctx.request(req)
  await tick()

  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].peer, PEER)
  assert.match(h.sent[0].text, /^🔐 terminal_shell：/)
  assert.match(h.sent[0].text, /\/approve 123456/)
  assert.match(h.sent[0].text, /60s 内有效/)
  assert.equal(h.answerer.pendingCount(), 1)
  assert.equal(h.clock.size, 1)

  h.clock.advance(DEFAULT_APPROVAL_TIMEOUT_MS)
  assert.equal(await promise, 'rejected')
  assert.equal(h.answerer.pendingCount(), 0)
  assert.equal(h.clock.size, 0)
  assert.ok(
    h.audits.some(
      (entry) =>
        entry.type === 'approval-decided' &&
        entry.outcome === 'rejected' &&
        entry.cause === 'timeout',
    ),
  )
})

test('a wrong code rejects the pending ask instead of approving it', async () => {
  const h = makeHarness()
  const promise = h.ctx.request(approvalRequest({ agent: h.agent }))
  await tick()

  const result = await h.answerer.answer({ peer: PEER, decision: 'approve', code: '000000' })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'wrong-code')
  assert.equal(await promise, 'rejected')
  assert.equal(h.answerer.pendingCount(), 0)
  assert.ok(
    h.audits.some(
      (entry) => entry.type === 'approval-decided' && entry.cause === 'wrong-code',
    ),
  )
})

test('a valid one-time code grants once and cannot be replayed', async () => {
  const h = makeHarness()
  const promise = h.ctx.request(approvalRequest({ agent: h.agent }))
  await tick()

  const approved = await h.answerer.answer({ peer: PEER, decision: 'approve', code: '123456' })
  assert.equal(approved.ok, true)
  assert.equal(approved.status, 'approved')
  assert.equal(approved.outcome, 'allowed-once')
  assert.equal(await promise, 'allowed-once')

  const replay = await h.answerer.answer({ peer: PEER, decision: 'approve', code: '123456' })
  assert.equal(replay.ok, false)
  assert.equal(replay.status, 'replayed')
  assert.equal(h.answerer.pendingCount(), 0)
  assert.ok(h.audits.some((entry) => entry.result === 'replayed'))
})

test('a valid code with /deny rejects the ask', async () => {
  const h = makeHarness()
  const promise = h.ctx.request(approvalRequest({ agent: h.agent }))
  await tick()

  const denied = await h.answerer.answer({ peer: PEER, decision: 'deny', code: '123456' })
  assert.equal(denied.status, 'denied')
  assert.equal(denied.outcome, 'rejected')
  assert.equal(await promise, 'rejected')
})

test('non-owner replies are rejected even with the right code', async () => {
  const h = makeHarness()
  const promise = h.ctx.request(approvalRequest({ agent: h.agent }))
  await tick()

  const result = await h.answerer.answer({
    peer: PEER,
    fromUserId: 'stranger@im.wechat',
    decision: 'approve',
    code: '123456',
  })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'not-owner')
  assert.equal(await promise, 'rejected')
  assert.ok(
    h.audits.some(
      (entry) => entry.type === 'approval-decided' && entry.cause === 'non-owner',
    ),
  )
})

test('aborting the request cancels it and drops the timer', async () => {
  const h = makeHarness()
  const controller = new AbortController()
  const promise = h.ctx.request(
    approvalRequest({ agent: h.agent, signal: controller.signal }),
  )
  await tick()
  assert.equal(h.answerer.pendingCount(), 1)

  controller.abort()
  assert.equal(await promise, 'cancelled')
  assert.equal(h.answerer.pendingCount(), 0)
  assert.equal(h.clock.size, 0)
  assert.ok(
    h.audits.some(
      (entry) =>
        entry.type === 'approval-decided' &&
        entry.outcome === 'cancelled' &&
        entry.cause === 'aborted',
    ),
  )
})

test('an already-aborted request is cancelled without asking the owner', async () => {
  const h = makeHarness()
  const controller = new AbortController()
  controller.abort()

  const outcome = await h.ctx.request(
    approvalRequest({ agent: h.agent, signal: controller.signal }),
  )
  assert.equal(outcome, 'cancelled')
  assert.equal(h.sent.length, 0)
  assert.equal(h.answerer.pendingCount(), 0)
})

test('three consecutive timeouts cancel the turn and tell the owner', async () => {
  const h = makeHarness({ codes: ['111111', '222222', '333333'] })
  for (let index = 0; index < 3; index += 1) {
    const promise = h.ctx.request(
      approvalRequest({ agent: h.agent, callId: `call-${index}` }),
    )
    await tick()
    h.clock.advance(DEFAULT_APPROVAL_TIMEOUT_MS)
    assert.equal(await promise, 'rejected')
  }
  await tick()

  assert.equal(h.cancels.length, 1)
  assert.equal(h.cancels[0].info.reason, 'approval-timeout')
  assert.equal(h.agent.cancelCalls.length, 1)
  assert.deepEqual(h.agent.cancelCalls[0].cause, { kind: 'user' })
  assert.ok(h.sent.some((item) => item.text === TIMEOUT_CANCEL_TEXT))
  assert.ok(
    h.audits.some(
      (entry) =>
        entry.type === 'approval-turn-cancelled' && entry.reason === 'approval-timeout',
    ),
  )

  // A later request in the cancelled turn is not asked again.
  const after = await h.ctx.request(
    approvalRequest({ agent: h.agent, callId: 'call-3' }),
  )
  assert.equal(after, 'cancelled')
})

test('an approved ask resets the consecutive timeout streak', async () => {
  const h = makeHarness({ codes: ['111111', '222222', '333333', '444444'], maxAsksPerTurn: 10 })
  for (let index = 0; index < 2; index += 1) {
    const promise = h.ctx.request(approvalRequest({ agent: h.agent, callId: `timeout-${index}` }))
    await tick()
    h.clock.advance(DEFAULT_APPROVAL_TIMEOUT_MS)
    assert.equal(await promise, 'rejected')
  }

  const approvedPromise = h.ctx.request(approvalRequest({ agent: h.agent, callId: 'ok' }))
  await tick()
  const approved = await h.answerer.answer({ peer: PEER, decision: 'approve', code: '333333' })
  assert.equal(approved.outcome, 'allowed-once')
  assert.equal(await approvedPromise, 'allowed-once')
  assert.equal(h.agent.cancelCalls.length, 0)

  // A fresh streak may start again; the earlier two do not count.
  const timeoutPromise = h.ctx.request(approvalRequest({ agent: h.agent, callId: 'after' }))
  await tick()
  h.clock.advance(DEFAULT_APPROVAL_TIMEOUT_MS)
  assert.equal(await timeoutPromise, 'rejected')
  assert.equal(h.agent.cancelCalls.length, 0)
})

test('the per-turn ask limit rejects without sending another prompt', async () => {
  const h = makeHarness({ maxAsksPerTurn: 1 })
  const first = h.ctx.request(approvalRequest({ agent: h.agent }))
  await tick()
  await h.answerer.answer({ peer: PEER, decision: 'approve', code: '123456' })
  assert.equal(await first, 'allowed-once')

  const second = await h.ctx.request(approvalRequest({ agent: h.agent, callId: 'call-2' }))
  assert.equal(second, 'rejected')
  assert.equal(h.sent.length, 1)
  assert.ok(h.audits.some((entry) => entry.type === 'approval-limit'))
})

test('a failed prompt send fails the ask closed', async () => {
  const h = makeHarness({ sendResult: { ok: false, reason: 'send-failed' } })
  const outcome = await h.ctx.request(approvalRequest({ agent: h.agent }))
  assert.equal(outcome, 'rejected')
  assert.equal(h.answerer.pendingCount(), 0)
  assert.ok(
    h.audits.some(
      (entry) => entry.type === 'approval-decided' && entry.cause === 'send-failed',
    ),
  )
})

test('the prompt shows only a redacted, truncated reason', async () => {
  const h = makeHarness()
  const reason =
    `${'a'.repeat(300)} sk-ABCDEFGH12345678 token=supersecret ` +
    'Bearer abcdefghijklmnop -----BEGIN PRIVATE KEY-----secret-----END PRIVATE KEY-----'
  const promise = h.ctx.request(approvalRequest({ agent: h.agent, reason }))
  await tick()

  const text = h.sent[0].text
  assert.ok(!text.includes('sk-ABCDEFGH'))
  assert.ok(!text.includes('supersecret'))
  assert.ok(!text.includes('abcdefghijklmnop'))
  assert.ok(!text.includes('secret-----END'))
  assert.ok(text.includes('…'))
  const summary = text.slice(text.indexOf('：') + 1, text.indexOf('\n'))
  assert.ok(summary.length <= DEFAULT_MAX_REASON_CHARS)

  h.clock.advance(DEFAULT_APPROVAL_TIMEOUT_MS)
  assert.equal(await promise, 'rejected')
})

test('other agents never steal the ask', async () => {
  const h = makeHarness()
  const other = { session: { id: 'other' }, cancel() {} }
  const delegated = await h.ctx.request(approvalRequest({ agent: other }), async () => 'rejected')
  assert.equal(delegated, 'rejected')
  assert.equal(h.sent.length, 0)
})

test('close rejects pending asks and flushes the audit file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-approval-'))
  try {
    const clock = fakeClock()
    const answerer = new ApprovalAnswerer({
      send: async () => ({ ok: true }),
      isOwner: () => true,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      codeFactory: () => '123456',
      dshHome: dir,
    })
    const ctx = fakeAgentContext()
    const agent = { session: { id: 'wx-1' }, cancel() {} }
    answerer.attach(ctx, agent, { peer: PEER })
    const promise = ctx.request({ agent, toolName: 'fs_write', callId: 'c1', reason: 'write' })
    await tick()

    await answerer.close()
    assert.equal(await promise, 'rejected')
    assert.equal(clock.size, 0)

    const file = defaultAuditFile(dir)
    const lines = (await readFile(file, 'utf8')).trim().split('\n')
    const entries = lines.map((line) => JSON.parse(line))
    assert.ok(entries.some((entry) => entry.type === 'approval-asked'))
    assert.ok(
      entries.some(
        (entry) => entry.type === 'approval-decided' && entry.cause === 'closed',
      ),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('formatApprovalMessage keeps the code and timeout visible', () => {
  const text = formatApprovalMessage({
    toolName: 'terminal_shell',
    summary: 'rm -rf build',
    code: '000123',
    timeoutMs: 60_000,
  })
  assert.equal(
    text,
    '🔐 terminal_shell：rm -rf build\n回复 /approve 000123 或 /deny 000123（60s 内有效）',
  )
})

test('code normalization accepts only six digits', () => {
  assert.equal(normalizeApprovalCode('012345'), '012345')
  assert.equal(normalizeApprovalCode(12345), '012345')
  assert.equal(normalizeApprovalCode('12345'), '')
  assert.equal(normalizeApprovalCode('1234567'), '')
  assert.equal(normalizeApprovalCode('abcdef'), '')
})

test('redactApprovalText trims a 200-character presentation cut', () => {
  const long = 'x'.repeat(500)
  const result = redactApprovalText(long)
  assert.equal(result.length, DEFAULT_MAX_REASON_CHARS)
  assert.ok(result.endsWith('…'))
})
