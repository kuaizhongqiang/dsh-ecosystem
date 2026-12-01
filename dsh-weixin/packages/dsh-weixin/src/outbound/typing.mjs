/**
 * Typing indicator keepalive (issue #71, 002 §5).
 *
 * `start` sends status=1 and re-sends it every `keepaliveMs`; `stop` cancels the
 * timer and sends status=2. Calls are fire-and-forget: a typing failure must
 * never delay or fail the actual reply, and the protocol layer owns the short
 * (<=3s) timeout / typing_ticket cache.
 */

import { assertClock, createSystemClock } from './clock.mjs'

export const DEFAULT_TYPING_KEEPALIVE_MS = 10_000

export class TypingController {
  #api
  #account
  #clock
  #enabled
  #keepaliveMs
  #log
  #active = new Map()

  constructor(options = {}) {
    const supported =
      options.api && typeof options.api.sendTyping === 'function' && options.enabled !== false
    const keepaliveMs = options.keepaliveMs ?? DEFAULT_TYPING_KEEPALIVE_MS
    if (supported && (!Number.isSafeInteger(keepaliveMs) || keepaliveMs <= 0)) {
      throw new TypeError('typing.keepaliveMs must be a positive integer')
    }
    this.#enabled = Boolean(supported)
    this.#api = options.api
    this.#account = options.account
    this.#clock = assertClock(options.clock ?? createSystemClock())
    this.#keepaliveMs =
      Number.isSafeInteger(keepaliveMs) && keepaliveMs > 0 ? keepaliveMs : DEFAULT_TYPING_KEEPALIVE_MS
    this.#log = typeof options.log === 'function' ? options.log : () => {}
  }

  get enabled() {
    return this.#enabled
  }

  /**
   * Start (or keep) the typing indicator for one peer.
   * @param {string} peer - sender peer key, used for de-duplication.
   * @param {string} toUserId - iLink recipient.
   */
  start(peer, toUserId) {
    if (!this.#enabled) return
    if (typeof peer !== 'string' || peer === '') return
    const existing = this.#active.get(peer)
    if (existing) {
      if (existing.toUserId !== toUserId) existing.toUserId = toUserId
      return
    }
    const entry = { toUserId, timer: null }
    this.#active.set(peer, entry)
    this.#send(peer, 1)
    const tick = () => {
      if (this.#active.get(peer) !== entry) return
      this.#send(peer, 1)
      entry.timer = this.#clock.setTimeout(tick, this.#keepaliveMs)
    }
    entry.timer = this.#clock.setTimeout(tick, this.#keepaliveMs)
  }

  /** Stop the typing indicator for one peer (status=2, best effort). */
  stop(peer) {
    if (!this.#enabled) return
    const entry = this.#active.get(peer)
    if (!entry) return
    this.#active.delete(peer)
    if (entry.timer !== null) this.#clock.clearTimeout(entry.timer)
    this.#send(peer, 2, entry.toUserId)
  }

  stopAll() {
    for (const peer of [...this.#active.keys()]) this.stop(peer)
  }

  #send(peer, status, toUserId) {
    const entry = this.#active.get(peer)
    const recipient = toUserId ?? entry?.toUserId
    if (typeof recipient !== 'string' || recipient === '') return
    let result
    try {
      result = this.#api.sendTyping({ account: this.#account, toUserId: recipient, status })
    } catch (err) {
      this.#logTypingError(err)
      return
    }
    if (result && typeof result.then === 'function') {
      result.then(undefined, (err) => this.#logTypingError(err))
    }
  }

  #logTypingError(err) {
    const code = err?.code ?? err?.ret ?? err?.errcode ?? 'error'
    this.#log('warn', 'weixin typing update failed', { code: String(code).slice(0, 40) })
  }
}

export function createTypingController(options) {
  return new TypingController(options)
}
