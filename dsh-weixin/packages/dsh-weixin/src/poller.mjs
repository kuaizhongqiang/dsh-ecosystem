/**
 * Per-account long-poll loop for dsh-weixin (issue #68, docs/002 §3 §6).
 *
 * One `PerAccountPoller` owns one account's `getupdates` loop. It is
 * transport-agnostic: the protocol layer (#67) is injected as `api` with
 * `getUpdates({ account, cursor, signal, timeoutMs })`. The loop:
 *
 *   - persists the cursor through `onBatch` before the next request (the
 *     inbound pipeline owns that ordering);
 *   - backs off exponentially (2s → 60s) on transport/API errors;
 *   - stops immediately on `-14` / auth failure and reports `needs-login`;
 *   - is fully abortable, and leaves no timer behind after `stop()`.
 *
 * `PollerManager` keeps one poller per account and reconciles them against the
 * account store (CLI login/logout, `-14`, `enabled` changes).
 */

import { maskPeer } from './log.mjs'

export const DEFAULT_BACKOFF = Object.freeze({
  initialMs: 2_000,
  maxMs: 60_000,
  factor: 2,
  maxAttempts: 10,
})

export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function numericCode(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

/**
 * Whether an iLink response/error means the bot token is no longer usable
 * (`-14` and auth failures). The protocol layer maps both to stable codes.
 */
export function isStaleTokenError(value) {
  if (!value || typeof value !== 'object') return false
  const codes = [value.code, value.ret, value.errcode]
  for (const code of codes) {
    if (code === 'STALE_TOKEN' || code === 'AUTH_FAILED') return true
    const number = numericCode(code)
    if (number === -14 || number === -2) return true
  }
  return false
}

/** Build a redaction-safe error for a non-zero `ret` response. */
export function apiResponseError(response) {
  const ret = numericCode(response?.ret) ?? 0
  const errcode = numericCode(response?.errcode) ?? 0
  const error = new Error(`getUpdates failed (ret=${ret}, errcode=${errcode})`)
  error.name = 'PollerApiError'
  error.code = 'API_ERROR'
  error.ret = ret
  error.errcode = errcode
  if (typeof response?.errmsg === 'string') error.errmsg = response.errmsg.slice(0, 200)
  return error
}

function errorCode(error) {
  const code = error?.code ?? error?.errcode ?? error?.ret
  if (typeof code === 'string' && code !== '') return code
  const number = numericCode(code)
  return number === undefined ? 'ERROR' : String(number)
}

function abortError() {
  const error = new Error('poll loop aborted')
  error.name = 'AbortError'
  return error
}

/**
 * One account's getupdates loop.
 */
export class PerAccountPoller {
  #account
  #api
  #onBatch
  #onStatus
  #onStaleToken
  #log
  #cursor
  #backoff
  #timers
  #now
  #longPollTimeoutMs
  #controller = null
  #loopPromise = null
  #running = false
  #attempts = 0
  #state = 'idle'
  #lastError = null
  #lastSuccessAt = null
  #nextRetryAt = null
  #updatedAt

  /**
   * @param {object} options
   * @param {object|(() => object)} options.account - account descriptor/getter.
   * @param {{ getUpdates: Function }} options.api
   * @param {(response: object) => Promise<unknown>} options.onBatch
   * @param {(snapshot: object) => void} [options.onStatus]
   * @param {(account: object, error: object) => Promise<unknown>|unknown} [options.onStaleToken]
   * @param {(level: string, message: string, meta?: object) => void} [options.log]
   * @param {string|(() => string)} [options.cursor]
   * @param {object} [options.backoff]
   * @param {{ setTimeout: Function, clearTimeout: Function }} [options.timers]
   * @param {() => number} [options.now]
   * @param {number} [options.longPollTimeoutMs]
   */
  constructor(options = {}) {
    if (!options.api || typeof options.api.getUpdates !== 'function') {
      throw new TypeError('PerAccountPoller requires api.getUpdates')
    }
    if (typeof options.onBatch !== 'function') {
      throw new TypeError('PerAccountPoller requires onBatch(response)')
    }
    this.#account = options.account
    this.#api = options.api
    this.#onBatch = options.onBatch
    this.#onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {}
    this.#onStaleToken =
      typeof options.onStaleToken === 'function' ? options.onStaleToken : () => {}
    this.#log = typeof options.log === 'function' ? options.log : () => {}
    this.#cursor = options.cursor ?? ''
    this.#backoff = {
      initialMs: positiveInteger(options.backoff?.initialMs, DEFAULT_BACKOFF.initialMs),
      maxMs: positiveInteger(options.backoff?.maxMs, DEFAULT_BACKOFF.maxMs),
      factor: positiveInteger(options.backoff?.factor, DEFAULT_BACKOFF.factor),
      maxAttempts: positiveInteger(options.backoff?.maxAttempts, DEFAULT_BACKOFF.maxAttempts),
    }
    this.#timers = {
      setTimeout: options.timers?.setTimeout ?? setTimeout,
      clearTimeout: options.timers?.clearTimeout ?? clearTimeout,
    }
    this.#now = typeof options.now === 'function' ? options.now : Date.now
    this.#longPollTimeoutMs = positiveInteger(
      options.longPollTimeoutMs,
      DEFAULT_LONG_POLL_TIMEOUT_MS,
    )
    this.#updatedAt = this.#now()
  }

  get accountId() {
    return this.#accountSnapshot()?.id ?? 'default'
  }

  get running() {
    return this.#running
  }

  /** Start the loop; idempotent. */
  start() {
    if (this.#running) return this
    this.#running = true
    this.#attempts = 0
    this.#controller = new AbortController()
    this.#setState('running', { nextRetryAt: null })
    this.#loopPromise = this.#loop().finally(() => {
      this.#loopPromise = null
    })
    return this
  }

  /** Abort the loop and wait for it to settle. Idempotent. */
  async stop() {
    const terminal = this.#state === 'needs-login'
    if (!this.#running && this.#loopPromise === null) {
      if (!terminal) this.#setState('stopped')
      return
    }
    this.#running = false
    try {
      this.#controller?.abort(abortError())
    } catch {
      // AbortController.abort never throws in supported Node versions.
    }
    if (this.#loopPromise) await this.#loopPromise.catch(() => {})
    if (!terminal) this.#setState('stopped', { nextRetryAt: null })
  }

  /** Detached status snapshot for `/status`, the settings page and tests. */
  snapshot() {
    return {
      accountId: this.accountId,
      state: this.#state,
      running: this.#running,
      attempts: this.#attempts,
      lastError: this.#lastError ? { ...this.#lastError } : null,
      lastSuccessAt: this.#lastSuccessAt,
      nextRetryAt: this.#nextRetryAt,
      updatedAt: this.#updatedAt,
    }
  }

  // -- loop ---------------------------------------------------------------

  async #loop() {
    while (this.#running && !this.#controller?.signal.aborted) {
      const account = this.#accountSnapshot()
      if (!account || typeof account !== 'object') {
        this.#setState('error', { lastError: { code: 'NO_ACCOUNT', message: 'account missing' } })
        return
      }
      try {
        const response = await this.#api.getUpdates({
          account,
          cursor: this.#cursorValue(),
          signal: this.#controller.signal,
          timeoutMs: this.#longPollTimeoutMs,
        })
        if (this.#controller.signal.aborted) return
        if (isStaleTokenError(response)) {
          await this.#needsLogin(response)
          return
        }
        if (
          response &&
          (numericCode(response.ret) !== undefined && numericCode(response.ret) !== 0 ||
            numericCode(response.errcode) !== undefined && numericCode(response.errcode) !== 0)
        ) {
          throw apiResponseError(response)
        }
        await this.#onBatch(response)
        if (!this.#running) return
        this.#attempts = 0
        this.#lastSuccessAt = this.#now()
        this.#nextRetryAt = null
        this.#setState('connected', { lastError: null, attempts: 0 })
      } catch (err) {
        if (this.#controller.signal.aborted || err?.name === 'AbortError') return
        if (isStaleTokenError(err)) {
          await this.#needsLogin(err)
          return
        }
        await this.#onFailure(err)
      }
    }
  }

  async #onFailure(err) {
    this.#attempts += 1
    const delay = this.#delayFor(this.#attempts)
    const state = this.#attempts >= this.#backoff.maxAttempts ? 'error' : 'reconnecting'
    this.#lastError = {
      code: errorCode(err),
      message: redactError(err),
      at: this.#now(),
    }
    this.#nextRetryAt = this.#now() + delay
    this.#setState(state, { lastError: this.#lastError, nextRetryAt: this.#nextRetryAt })
    this.#log('warn', 'weixin poller request failed; backing off', {
      account: maskPeer(this.accountId),
      state,
      attempts: this.#attempts,
      retryInMs: delay,
      code: this.#lastError.code,
    })
    if (!this.#running) return
    await this.#wait(delay)
  }

  #delayFor(attempt) {
    const raw = this.#backoff.initialMs * this.#backoff.factor ** Math.max(0, attempt - 1)
    return Math.min(this.#backoff.maxMs, Math.max(this.#backoff.initialMs, Math.floor(raw)))
  }

  async #needsLogin(reason) {
    this.#lastError = {
      code: errorCode(reason),
      message: 'bot token is no longer valid; scan the QR code again',
      at: this.#now(),
    }
    this.#nextRetryAt = null
    this.#setState('needs-login', { lastError: this.#lastError, nextRetryAt: null })
    this.#log('warn', 'weixin poller stopped: token needs a new scan', {
      account: maskPeer(this.accountId),
      code: this.#lastError.code,
    })
    try {
      await this.#onStaleToken(this.#accountSnapshot(), this.#lastError)
    } catch (err) {
      this.#log('warn', 'weixin poller stale-token handler failed', {
        code: errorCode(err),
      })
    }
    this.#running = false
  }

  #wait(ms) {
    return new Promise((resolve) => {
      if (!this.#running || this.#controller?.signal.aborted) {
        resolve(false)
        return
      }
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        this.#controller?.signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = () => {
        this.#timers.clearTimeout(timer)
        finish(false)
      }
      const timer = this.#timers.setTimeout(() => finish(true), Math.max(0, ms))
      timer?.unref?.()
      this.#controller?.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  #setState(state, extra = {}) {
    this.#state = state
    this.#updatedAt = this.#now()
    if (Object.prototype.hasOwnProperty.call(extra, 'lastError')) {
      this.#lastError = extra.lastError
    }
    if (Object.prototype.hasOwnProperty.call(extra, 'nextRetryAt')) {
      this.#nextRetryAt = extra.nextRetryAt
    }
    if (Number.isSafeInteger(extra.attempts)) this.#attempts = extra.attempts
    const snapshot = this.snapshot()
    try {
      this.#onStatus(snapshot)
    } catch (err) {
      this.#log('warn', 'weixin poller status observer failed', { code: errorCode(err) })
    }
  }

  #accountSnapshot() {
    const value = typeof this.#account === 'function' ? this.#account() : this.#account
    return value && typeof value === 'object' ? value : null
  }

  #cursorValue() {
    const value = typeof this.#cursor === 'function' ? this.#cursor() : this.#cursor
    return typeof value === 'string' ? value : ''
  }
}

function redactError(error) {
  const message = typeof error?.message === 'string' ? error.message : 'request failed'
  return message.replace(/Bearer\s+\S+/gi, 'Bearer ***').slice(0, 300)
}

/**
 * One poller per account, reconciled against the account store.
 */
export class PollerManager {
  #apiFactory
  #onBatch
  #onStaleToken
  #onStatus
  #resolveAccount
  #log
  #backoff
  #timers
  #now
  #longPollTimeoutMs
  #pollers = new Map()

  /**
   * @param {object} options
   * @param {(account: object) => object|null} options.apiFactory
   * @param {(account: object, response: object) => Promise<unknown>} options.onBatch
   * @param {(account: object, error: object) => Promise<unknown>|unknown} [options.onStaleToken]
   * @param {(account: object, snapshot: object) => void} [options.onStatus]
   * @param {(accountId: string) => object|null} [options.resolveAccount] - live account lookup.
   * @param {(level: string, message: string, meta?: object) => void} [options.log]
   * @param {object} [options.backoff]
   * @param {object} [options.timers]
   * @param {() => number} [options.now]
   * @param {number} [options.longPollTimeoutMs]
   */
  constructor(options = {}) {
    if (typeof options.apiFactory !== 'function') {
      throw new TypeError('PollerManager requires apiFactory(account)')
    }
    if (typeof options.onBatch !== 'function') {
      throw new TypeError('PollerManager requires onBatch(account, response)')
    }
    this.#apiFactory = options.apiFactory
    this.#onBatch = options.onBatch
    this.#onStaleToken =
      typeof options.onStaleToken === 'function' ? options.onStaleToken : () => {}
    this.#onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {}
    this.#resolveAccount =
      typeof options.resolveAccount === 'function' ? options.resolveAccount : null
    this.#log = typeof options.log === 'function' ? options.log : () => {}
    this.#backoff = options.backoff
    this.#timers = options.timers
    this.#now = options.now
    this.#longPollTimeoutMs = options.longPollTimeoutMs
  }

  /**
   * Start pollers for the given eligible accounts, restart changed tokens, and
   * stop pollers whose account left the list.
   *
   * @param {object[]} accounts - eligible accounts with `id`, `botToken`, `baseurl`, `cursor`.
   * @returns {Promise<string[]>} running account ids.
   */
  async sync(accounts) {
    const eligible = new Map()
    for (const account of Array.isArray(accounts) ? accounts : []) {
      if (!account || typeof account !== 'object' || typeof account.id !== 'string') continue
      eligible.set(account.id, account)
    }

    for (const [id, entry] of [...this.#pollers]) {
      if (!eligible.has(id)) {
        await entry.poller.stop()
        this.#pollers.delete(id)
      }
    }

    for (const [id, account] of eligible) {
      const fingerprint = `${account.botToken ?? ''}\u0000${account.baseurl ?? ''}\u0000${account.baseUrl ?? ''}`
      const existing = this.#pollers.get(id)
      if (existing?.fingerprint === fingerprint) continue
      if (existing) {
        await existing.poller.stop()
        this.#pollers.delete(id)
      }
      const api = this.#apiFactory(account)
      if (!api || typeof api.getUpdates !== 'function') {
        this.#onStatus(account, {
          accountId: id,
          state: 'protocol-unavailable',
          running: false,
          attempts: 0,
          lastError: null,
          lastSuccessAt: null,
          nextRetryAt: null,
          updatedAt: this.#now?.() ?? Date.now(),
        })
        continue
      }
      const live = () => this.#resolveAccount?.(id) ?? account
      const poller = new PerAccountPoller({
        account: live,
        api,
        cursor: () => live().cursor ?? '',
        onBatch: (response) => this.#onBatch(live(), response),
        onStaleToken: (current, error) => this.#onStaleToken(current ?? live(), error),
        onStatus: (snapshot) => this.#onStatus(live(), snapshot),
        log: this.#log,
        ...(this.#backoff ? { backoff: this.#backoff } : {}),
        ...(this.#timers ? { timers: this.#timers } : {}),
        ...(this.#now ? { now: this.#now } : {}),
        ...(this.#longPollTimeoutMs ? { longPollTimeoutMs: this.#longPollTimeoutMs } : {}),
      })
      this.#pollers.set(id, { poller, fingerprint, account })
      poller.start()
    }
    return [...this.#pollers.keys()]
  }

  get(accountId) {
    return this.#pollers.get(accountId)?.poller
  }

  snapshots() {
    return [...this.#pollers.values()].map((entry) => entry.poller.snapshot())
  }

  async stop(accountId) {
    const entry = this.#pollers.get(accountId)
    if (!entry) return false
    this.#pollers.delete(accountId)
    await entry.poller.stop()
    return true
  }

  async stopAll() {
    const entries = [...this.#pollers.values()]
    this.#pollers.clear()
    await Promise.allSettled(entries.map((entry) => entry.poller.stop()))
  }
}
