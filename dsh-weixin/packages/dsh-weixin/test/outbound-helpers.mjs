/** Shared fakes for outbound tests. No network, no real timers unless a test asks. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createOutboundSender } from '../src/outbound/index.mjs'

/** Deterministic clock: tests call `advance(ms)` instead of sleeping. */
export function createManualClock(start = 0) {
  let now = start
  let nextId = 1
  const timers = new Map()

  const clock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId
      nextId += 1
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    sleep(ms) {
      return new Promise((resolve) => clock.setTimeout(resolve, ms))
    },
    get pendingTimers() {
      return timers.size
    },
    async advance(ms) {
      const target = now + Math.max(0, Number(ms) || 0)
      for (;;) {
        let next = null
        for (const [id, timer] of timers) {
          if (timer.at > target) continue
          if (!next || timer.at < next.timer.at || (timer.at === next.timer.at && id < next.id)) {
            next = { id, timer }
          }
        }
        if (!next) break
        timers.delete(next.id)
        now = Math.max(now, next.timer.at)
        next.timer.fn()
        await tick()
      }
      now = target
      await tick()
    },
  }
  return clock
}

/** Flush promise jobs and immediate callbacks without advancing fake time. */
export function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

export async function makeTempDir(context) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-outbound-'))
  context.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

export function createFakeApi({ messageHandler, typingHandler } = {}) {
  const calls = { message: [], typing: [] }
  const api = {
    calls,
    messageHandler,
    typingHandler,
    async sendMessage(request) {
      calls.message.push(request)
      if (typeof api.messageHandler === 'function') {
        return api.messageHandler(request, calls.message.length)
      }
      return {
        ret: 0,
        message_id: `message-${calls.message.length}`,
        context_token: `context-${calls.message.length}`,
      }
    },
    async sendTyping(request) {
      calls.typing.push(request)
      if (typeof api.typingHandler === 'function') {
        return api.typingHandler(request, calls.typing.length)
      }
      return { ret: 0 }
    },
  }
  return api
}

export function makeLogger() {
  const lines = []
  const logger = (level, message, meta) => {
    lines.push({ level, message, meta })
  }
  logger.lines = lines
  return logger
}

export function textBody(text) {
  return { type: 1, text_item: { text } }
}

/**
 * Build a sender with a temp undelivered file. Returns the pieces tests need.
 * The caller awaits this helper; `t.after` closes the sender.
 */
export async function makeSender(context, overrides = {}) {
  const dir = overrides.dir ?? (await makeTempDir(context))
  const api = overrides.api ?? createFakeApi()
  const clock = overrides.clock ?? createManualClock()
  const logger = overrides.logger ?? makeLogger()
  const account = {
    id: 'acct-1',
    owner: 'owner@im.wechat',
    channelVersion: '2.4.10',
    contextTokens: new Map(),
    ...overrides.account,
  }
  const limits = {
    undeliveredFile: join(dir, 'undelivered.jsonl'),
    ...overrides.limits,
  }
  const sender = createOutboundSender({ account, api, logger, limits, clock })
  context.after(() => sender.close())
  return { sender, api, clock, logger, account, limits, dir }
}

/** Let queued stream flushes settle without advancing fake time. */
export async function settle(sender, rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await tick()
    await sender.flush()
  }
}
