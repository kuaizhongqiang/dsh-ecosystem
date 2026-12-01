import assert from 'node:assert/strict'
import test from 'node:test'

import { RateLimiter } from '../src/outbound/index.mjs'
import { createManualClock, tick } from './outbound-helpers.mjs'

test('5 sends are immediate, the 6th waits for the 60s window', async () => {
  const clock = createManualClock()
  const limiter = new RateLimiter({ count: 5, windowMs: 60_000, minIntervalMs: 12_000, clock })
  const sentAt = []

  for (let i = 0; i < 5; i += 1) {
    await limiter.acquire()
    sentAt.push(clock.now())
  }
  assert.deepEqual(sentAt, [0, 0, 0, 0, 0])
  assert.equal(limiter.windowCount, 5)

  let sixth = null
  const sixthPromise = limiter.acquire().then(() => {
    sixth = clock.now()
  })
  await tick()
  assert.equal(sixth, null, 'the 6th send must wait')

  await clock.advance(60_000)
  await sixthPromise
  assert.equal(sixth, 60_000)
})

test('after throttling, sends are spaced by minIntervalMs', async () => {
  const clock = createManualClock()
  const limiter = new RateLimiter({ count: 5, windowMs: 60_000, minIntervalMs: 12_000, clock })
  for (let i = 0; i < 5; i += 1) await limiter.acquire()

  const times = []
  const acquire = () =>
    limiter.acquire().then(() => {
      times.push(clock.now())
    })

  const sixth = acquire()
  await tick()
  await clock.advance(60_000)
  await sixth

  const seventh = acquire()
  await tick()
  assert.deepEqual(times, [60_000], '7th is still waiting 12s after the 6th')
  await clock.advance(12_000)
  await seventh
  assert.deepEqual(times, [60_000, 72_000])
})

test('resetThrottle lets an idle account send immediately again', async () => {
  const clock = createManualClock()
  const limiter = new RateLimiter({ count: 5, windowMs: 60_000, minIntervalMs: 12_000, clock })
  for (let i = 0; i < 5; i += 1) await limiter.acquire()
  const sixth = limiter.acquire()
  await tick()
  await clock.advance(60_000)
  await sixth
  limiter.resetThrottle()
  const before = clock.now()
  await limiter.acquire()
  assert.equal(clock.now(), before)
})

test('concurrent acquires are served in FIFO order', async () => {
  const clock = createManualClock()
  const limiter = new RateLimiter({ count: 2, windowMs: 1000, minIntervalMs: 0, clock })
  const order = []
  const promises = [1, 2, 3, 4].map((id) =>
    limiter.acquire().then(() => {
      order.push(id)
    }),
  )
  await tick()
  assert.deepEqual(order, [1, 2], 'only the first two fit in the window')
  await clock.advance(1000)
  await Promise.all(promises)
  assert.deepEqual(order, [1, 2, 3, 4])
})

test('invalid limits are rejected', () => {
  assert.throws(() => new RateLimiter({ count: 0 }), TypeError)
  assert.throws(() => new RateLimiter({ windowMs: 0 }), TypeError)
  assert.throws(() => new RateLimiter({ minIntervalMs: -1 }), TypeError)
})
