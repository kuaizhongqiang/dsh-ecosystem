/**
 * Account-wide send rate limiter (issue #71, 001 §5, 002 §6).
 *
 * Sliding window: at most `limit` sends in any `windowMs`. Once a send has to
 * wait for the window, subsequent sends keep a `minIntervalMs` gap until the
 * caller reports the queue idle (`resetThrottle()`), which is what the design's
 * “超限进发送队列，最小间隔 12s” means in practice. A normal streaming burst
 * (<= limit) is not slowed down by the 12s gap.
 */

import { assertClock, createSystemClock } from './clock.mjs'

export const DEFAULT_RATE_LIMITS = Object.freeze({
  count: 5,
  windowMs: 60_000,
  minIntervalMs: 12_000,
})

export class RateLimiter {
  #limit
  #windowMs
  #minIntervalMs
  #clock
  #timestamps = []
  #lastSentAt = null
  #throttled = false
  #chain = Promise.resolve()

  constructor(options = {}) {
    const count = options.count ?? options.limit ?? DEFAULT_RATE_LIMITS.count
    const windowMs = options.windowMs ?? DEFAULT_RATE_LIMITS.windowMs
    const minIntervalMs = options.minIntervalMs ?? DEFAULT_RATE_LIMITS.minIntervalMs
    if (!Number.isSafeInteger(count) || count <= 0) {
      throw new TypeError('rate.count must be a positive integer')
    }
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
      throw new TypeError('rate.windowMs must be a positive integer')
    }
    if (!Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0) {
      throw new TypeError('rate.minIntervalMs must be a non-negative integer')
    }
    this.#limit = count
    this.#windowMs = windowMs
    this.#minIntervalMs = minIntervalMs
    this.#clock = assertClock(options.clock ?? createSystemClock())
  }

  get limit() {
    return this.#limit
  }

  get windowMs() {
    return this.#windowMs
  }

  get minIntervalMs() {
    return this.#minIntervalMs
  }

  get throttled() {
    return this.#throttled
  }

  /** Sends currently inside the sliding window. */
  get windowCount() {
    this.#prune(this.#clock.now())
    return this.#timestamps.length
  }

  /**
   * Wait for a send slot and reserve it. Calls are served in FIFO order.
   * @returns {Promise<void>}
   */
  acquire() {
    const previous = this.#chain
    let release
    this.#chain = new Promise((resolve) => {
      release = resolve
    })
    return previous.then(async () => {
      try {
        await this.#waitForSlot()
      } finally {
        release()
      }
    })
  }

  /** Clear the post-throttle minimum interval (call when the queue is idle). */
  resetThrottle() {
    this.#throttled = false
    this.#lastSentAt = null
  }

  async #waitForSlot() {
    for (;;) {
      const now = this.#clock.now()
      this.#prune(now)
      const windowWait =
        this.#timestamps.length >= this.#limit
          ? this.#timestamps[0] + this.#windowMs - now
          : 0
      const intervalWait =
        this.#throttled && this.#lastSentAt !== null
          ? this.#lastSentAt + this.#minIntervalMs - now
          : 0
      const wait = Math.max(windowWait, intervalWait)
      if (wait > 0) {
        this.#throttled = true
        await this.#clock.sleep(wait)
        continue
      }
      this.#timestamps.push(now)
      this.#lastSentAt = now
      return
    }
  }

  #prune(now) {
    const cutoff = now - this.#windowMs
    let drop = 0
    while (drop < this.#timestamps.length && this.#timestamps[drop] <= cutoff) drop += 1
    if (drop > 0) this.#timestamps.splice(0, drop)
  }
}
