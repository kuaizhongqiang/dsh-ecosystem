/**
 * Outbound sender for dsh-weixin (issue #71).
 *
 * This is the only place that calls iLink `sendmessage` for the plugin
 * (boundary set 2026-12-01): command/media/notify/tool modules call
 * `sendText` / `sendMedia` / `flush` / `pending` and must not build requests
 * themselves.
 *
 * Responsibilities:
 *   - 2,000-character splitting and per-peer FIFO ordering;
 *   - account-wide sliding-window rate limiting (5/60s default, 12s after
 *     throttling);
 *   - retry 2x with exponential backoff, `-14` without retry;
 *   - persistent `undelivered.jsonl` queue and restart resume;
 *   - stream buffering, 4s placeholder, typing keepalive;
 *   - type 11/12 tool-progress items (the bridge caps them at 3 per turn).
 *
 * The protocol layer (#67) is injected as `api`; media upload (#72) is not
 * this module's job — `sendMedia` accepts an already-uploaded item.
 */

import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'

import { assertClock, createSystemClock } from './clock.mjs'
import { RateLimiter } from './rate-limit.mjs'
import { MAX_TEXT_CHARS, splitText, textLength } from './split.mjs'
import { TypingController } from './typing.mjs'
import { UndeliveredStore, defaultUndeliveredFile } from './undelivered.mjs'

export const DEFAULT_PLACEHOLDER_TEXT = '⏳ 思考中…'
export const OVERFLOW_TEXT = '仍在执行…'
export const SENTENCE_END = /[。！？；\n]/

const BRIDGE_EVENTS = Object.freeze([
  'turn-start',
  'assistant-delta',
  'tool-progress',
  'tool-overflow',
  'turn-end',
  'turn-idle',
])

const DEFAULT_LIMITS = Object.freeze({
  rate: Object.freeze({ count: 5, windowMs: 60_000, minIntervalMs: 12_000 }),
  retry: Object.freeze({ retries: 2, baseDelayMs: 1000, maxDelayMs: 8000 }),
  text: Object.freeze({ maxChars: MAX_TEXT_CHARS }),
  streaming: Object.freeze({
    enabled: true,
    minIntervalMs: 2500,
    triggerChars: 200,
    maxChunksPerTurn: 4,
    placeholderAfterMs: 4000,
    placeholderText: DEFAULT_PLACEHOLDER_TEXT,
  }),
  typing: Object.freeze({ enabled: true, keepaliveMs: 10_000 }),
})

export class OutboundError extends Error {
  constructor(code, message, options = {}) {
    super(message, { cause: options.cause })
    this.name = 'OutboundError'
    this.code = String(code)
    if (options.ret !== undefined) this.ret = options.ret
    if (options.errcode !== undefined) this.errcode = options.errcode
    if (options.errmsg !== undefined) this.errmsg = options.errmsg
  }
}

/**
 * Create the account's outbound sender.
 *
 * @param {object} options
 * @param {object|string} options.account - account descriptor (see docs/009).
 * @param {{ sendMessage: Function, sendTyping?: Function }} options.api
 * @param {Function|object} [options.logger]
 * @param {object} [options.limits]
 * @param {object} [options.clock] - test seam.
 */
export function createOutboundSender(options = {}) {
  return new OutboundSender(options)
}

export class OutboundSender {
  #account
  #accountId
  #channelVersion
  #botAgent
  #api
  #log
  #limits
  #clock
  #limiter
  #typing
  #store
  #emitter
  #queues = new Map()
  #turns = new Map()
  #contextTokens = new Map()
  #idleResolvers = []
  #resumePromise = null
  #staleToken = false
  #staleError = null
  #staleNotified = false
  #bridgeDetach = null
  #closed = false

  constructor(options = {}) {
    this.#account = normalizeAccount(options.account)
    this.#accountId = this.#account.id
    this.#channelVersion = this.#account.channelVersion
    this.#botAgent = this.#account.botAgent

    if (!options.api || typeof options.api.sendMessage !== 'function') {
      throw new TypeError('createOutboundSender requires api.sendMessage')
    }
    this.#api = options.api
    this.#log = createLog(options.logger)
    this.#limits = normalizeLimits(options.limits)
    this.#clock = assertClock(options.clock ?? createSystemClock())

    this.#limiter = new RateLimiter({ ...this.#limits.rate, clock: this.#clock })
    this.#typing = new TypingController({
      api: this.#api,
      account: this.#account.raw,
      clock: this.#clock,
      enabled: this.#limits.typing.enabled,
      keepaliveMs: this.#limits.typing.keepaliveMs,
      log: this.#log,
    })
    this.#store = new UndeliveredStore({
      file: this.#limits.undeliveredFile ?? defaultUndeliveredFile(),
      log: this.#log,
      maxRecords: this.#limits.maxUndelivered,
    })
    this.#emitter = new EventEmitter()
    this.#emitter.setMaxListeners(50)
    this.#resumePromise = this.#resumeUndelivered()
  }

  get accountId() {
    return this.#accountId
  }

  get closed() {
    return this.#closed
  }

  get staleToken() {
    return this.#staleToken
  }

  /** Subscribe to `send-failed` / `stale-token`. Returns an unsubscribe fn. */
  on(name, handler) {
    if (typeof handler !== 'function') throw new TypeError('on(name, handler) requires a function')
    this.#emitter.on(name, handler)
    return () => this.#emitter.off(name, handler)
  }

  off(name, handler) {
    this.#emitter.off(name, handler)
  }

  /** Number of send jobs queued or in flight (does not count stream buffers). */
  pending() {
    let total = 0
    for (const queue of this.#queues.values()) {
      total += queue.jobs.length + (queue.active ? 1 : 0)
    }
    return total
  }

  /**
   * Send text, splitting it at 2,000 characters if needed.
   * @param {string|object} peer
   * @param {string} text
   */
  sendText(peer, text) {
    return this.#sendText(peer, text, {})
  }

  /**
   * Send one already-uploaded iLink item (image/file/video/voice). #72 owns
   * encryption and upload; this method owns packaging/retry/limiting.
   * @param {string|object} peer
   * @param {object} item
   */
  async sendMedia(peer, item) {
    if (this.#closed) throw new OutboundError('CLOSED', 'sender is closed')
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new TypeError('sendMedia(peer, item) requires one item object')
    }
    if (!Number.isSafeInteger(item.type)) {
      throw new TypeError('sendMedia item requires an integer type')
    }
    const target = this.#target(peer)
    const result = await this.#enqueueItems(target, [item], { kind: 'media' })
    return aggregateResults([result])
  }

  /** Wait for the send queue (including restart resume) to become empty. */
  async flush() {
    if (this.#resumePromise) await this.#resumePromise
    await this.#waitIdle()
    return this.pending()
  }

  /** Persisted undelivered records for this account. */
  async undelivered() {
    const records = await this.#store.readAll()
    return records.filter((record) => record.accountId === this.#accountId)
  }

  /**
   * The shared queue instance (single writer per process, docs/009 §5).
   * The notify service (#77) reuses it for over-window records.
   */
  get undeliveredStore() {
    return this.#store
  }

  async undeliveredCount() {
    return (await this.undelivered()).length
  }

  /**
   * Retry persisted undelivered records. The constructor starts one resume,
   * but at host start the protocol layer may not be loaded yet; the host calls
   * this again once the runtime has a usable API.
   */
  async retryUndelivered() {
    if (this.#closed) return
    await this.#resumeUndelivered()
  }

  /** Start/stop typing outside a turn (e.g. slash commands). */
  startTyping(peer) {
    const target = this.#target(peer)
    this.#typing.start(target.key, target.toUserId)
  }

  stopTyping(peer) {
    const target = this.#target(peer)
    this.#typing.stop(target.key)
  }

  /**
   * Feed one session-bridge event (006 §4). Unknown events are ignored.
   * @param {string} name
   * @param {object} payload
   */
  handleEvent(name, payload = {}) {
    switch (name) {
      case 'turn-start':
        return this.#startTurn(payload)
      case 'assistant-delta':
        this.#onDelta(payload)
        return undefined
      case 'tool-progress':
        return this.#sendToolProgress(payload)
      case 'tool-overflow':
        return this.#sendText(payload.peer, payload.text ?? OVERFLOW_TEXT, {
          runId: payload.runId,
          kind: 'tool-overflow',
        })
      case 'turn-end':
        this.#onTurnEnd(payload)
        return undefined
      case 'turn-idle':
        return this.#onTurnIdle(payload)
      default:
        return undefined
    }
  }

  /** Subscribe to the bridge's outbound-facing events. Returns a detach fn. */
  attachBridge(bridge) {
    if (!bridge || typeof bridge.on !== 'function') {
      throw new TypeError('attachBridge(bridge) requires bridge.on(name, handler)')
    }
    const unsubscribers = BRIDGE_EVENTS.map((name) =>
      bridge.on(name, (payload) => {
        try {
          const result = this.handleEvent(name, payload)
          if (result && typeof result.then === 'function') {
            result.catch((err) => this.#log('warn', `weixin outbound ${name} failed`, {
              code: safeCode(err),
            }))
          }
        } catch (err) {
          this.#log('warn', `weixin outbound ${name} failed`, { code: safeCode(err) })
        }
      }),
    )
    const detach = () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
      if (this.#bridgeDetach === detach) this.#bridgeDetach = null
    }
    this.#bridgeDetach = detach
    return detach
  }

  /** After a re-scan, allow sends again (the account state is valid again). */
  clearStaleToken() {
    this.#staleToken = false
    this.#staleError = null
    this.#staleNotified = false
  }

  /**
   * Stop typing/stream timers and detach listeners. Call `flush()` first if the
   * remaining queue should be delivered; this method does not force sends.
   */
  close() {
    if (this.#closed) return
    this.#closed = true
    this.#typing.stopAll()
    for (const turn of this.#turns.values()) {
      this.#clearTurnTimers(turn)
    }
    this.#turns.clear()
    if (this.#bridgeDetach) {
      this.#bridgeDetach()
      this.#bridgeDetach = null
    }
    this.#emitter.removeAllListeners()
    for (const resolve of this.#idleResolvers.splice(0)) resolve()
  }

  // -- sending ------------------------------------------------------------

  async #sendText(peer, text, { runId, kind = 'text' } = {}) {
    if (this.#closed) throw new OutboundError('CLOSED', 'sender is closed')
    if (typeof text !== 'string') throw new TypeError('sendText(peer, text) requires a string')
    const target = this.#target(peer)
    const maxChars = this.#limits.text.maxChars
    const parts = splitText(text, { maxChars }).filter((part) => part.trim() !== '')
    if (parts.length === 0) return aggregateResults([])
    const results = await Promise.all(
      parts.map((part) =>
        this.#enqueueItems(
          target,
          [{ type: 1, text_item: { text: part } }],
          { kind, runId, text: part },
        ),
      ),
    )
    return aggregateResults(results)
  }

  #enqueueItems(target, items, { kind, runId, text, contextToken, clientId, recordId } = {}) {
    if (this.#closed) {
      return Promise.reject(new OutboundError('CLOSED', 'sender is closed'))
    }
    const job = {
      kind,
      peer: target.key,
      toUserId: target.toUserId,
      items,
      runId,
      text,
      contextToken,
      recordId,
      clientId: clientId ?? randomUUID(),
    }
    return new Promise((resolve) => {
      const queue = this.#queueFor(job.peer)
      queue.jobs.push({ job, resolve })
      this.#drain(queue)
    })
  }

  #queueFor(key) {
    let queue = this.#queues.get(key)
    if (!queue) {
      queue = { jobs: [], active: false }
      this.#queues.set(key, queue)
    }
    return queue
  }

  #drain(queue) {
    if (queue.active) return
    queue.active = true
    void (async () => {
      try {
        while (queue.jobs.length > 0) {
          const entry = queue.jobs.shift()
          let result
          try {
            result = await this.#deliver(entry.job)
          } catch (err) {
            try {
              result = await this.#defer(entry.job, normalizeError(err), 0, 'send-failed')
            } catch (deferError) {
              result = {
                ok: false,
                queued: false,
                kind: entry.job.kind,
                peer: entry.job.peer,
                error: normalizeError(deferError),
                reason: 'send-failed',
              }
            }
          }
          entry.resolve(result)
        }
      } finally {
        queue.active = false
        this.#maybeIdle()
      }
    })()
  }

  async #deliver(job) {
    const { retries, baseDelayMs, maxDelayMs } = this.#limits.retry
    let attempts = 0
    let lastError = null

    for (;;) {
      attempts += 1
      if (this.#closed) {
        return this.#defer(job, { code: 'CLOSED', message: 'sender is closed' }, attempts, 'send-failed')
      }
      if (this.#staleToken) {
        const error = this.#staleError ?? { code: 'STALE_TOKEN', message: 'token is stale' }
        return this.#defer(job, error, attempts, 'stale-token')
      }

      try {
        await this.#limiter.acquire()
        const body = this.#buildBody(job)
        const response = await this.#api.sendMessage({ account: this.#account.raw, body })
        this.#validateResponse(response)
        this.#rememberContextToken(job.peer, response?.context_token)
        return {
          ok: true,
          peer: job.peer,
          kind: job.kind,
          attempts,
          messageId: typeof response?.message_id === 'string' ? response.message_id : null,
          at: this.#clock.now(),
        }
      } catch (err) {
        lastError = normalizeError(err)
        if (isStaleToken(err) || lastError.code === '-14' || lastError.code === 'STALE_TOKEN') {
          this.#markStale(lastError)
          return this.#defer(job, lastError, attempts, 'stale-token')
        }
        if (attempts > retries) {
          return this.#defer(job, lastError, attempts, 'send-failed')
        }
        const delay = Math.min(baseDelayMs * 2 ** (attempts - 1), maxDelayMs)
        this.#log('warn', 'weixin send failed; retrying', {
          code: lastError.code,
          delay,
          kind: job.kind,
        })
        await this.#clock.sleep(delay)
      }
    }
  }

  #buildBody(job) {
    const contextToken = job.contextToken ?? this.#contextToken(job.peer, job.toUserId)
    return {
      msg: {
        from_user_id: '',
        to_user_id: job.toUserId,
        client_id: job.clientId,
        message_type: 2,
        message_state: 2,
        ...(typeof contextToken === 'string' && contextToken !== ''
          ? { context_token: contextToken }
          : {}),
        ...(typeof job.runId === 'string' && job.runId !== '' ? { run_id: job.runId } : {}),
        item_list: job.items,
      },
      base_info: {
        channel_version: this.#channelVersion,
        ...(this.#botAgent ? { bot_agent: this.#botAgent } : {}),
      },
    }
  }

  #validateResponse(response) {
    if (!response || typeof response !== 'object') {
      throw new OutboundError('INVALID_RESPONSE', 'sendmessage returned no response object')
    }
    const ret = toInteger(response.ret)
    const errcode = toInteger(response.errcode)
    if (ret !== 0 || errcode !== 0) {
      const code = errcode !== 0 ? errcode : ret
      throw new OutboundError(code, String(response.errmsg ?? 'sendmessage failed'), {
        ret,
        errcode,
        errmsg: response.errmsg,
      })
    }
  }

  async #defer(job, error, attempts, reason) {
    const record = {
      accountId: this.#accountId,
      peer: job.peer,
      toUserId: job.toUserId,
      items: job.items,
      contextToken: job.contextToken ?? this.#contextToken(job.peer, job.toUserId),
      clientId: job.clientId,
      runId: job.runId ?? null,
      reason,
      attempts,
      createdAt: this.#clock.now(),
      lastError: error,
    }

    let queued = Boolean(job.recordId)
    if (!job.recordId) {
      try {
        await this.#store.append(record)
        queued = true
      } catch (err) {
        this.#log('error', 'weixin undelivered write failed', { code: safeCode(err) })
      }
    }

    const itemType = Number.isSafeInteger(job.items?.[0]?.type) ? job.items[0].type : null
    const payload = {
      accountId: this.#accountId,
      peer: job.peer,
      kind: job.kind ?? 'text',
      itemType,
      ...(typeof job.text === 'string' ? { text: job.text } : {}),
      attempts,
      at: this.#clock.now(),
      queued,
      reason,
      error,
    }
    this.#emit('send-failed', payload)
    this.#log('warn', 'weixin send undelivered', {
      kind: payload.kind,
      reason,
      code: error.code,
      queued,
    })
    return {
      ok: false,
      queued,
      peer: job.peer,
      kind: payload.kind,
      attempts,
      error,
      reason,
      at: payload.at,
    }
  }

  #markStale(error) {
    this.#staleToken = true
    this.#staleError = error
    if (this.#staleNotified) return
    this.#staleNotified = true
    this.#log('warn', 'weixin token is stale; sends are paused until re-scan', {
      code: error?.code,
    })
    this.#emit('stale-token', {
      accountId: this.#accountId,
      error,
      at: this.#clock.now(),
    })
  }

  #emit(name, payload) {
    try {
      this.#emitter.emit(name, payload)
    } catch (err) {
      this.#log('warn', `weixin outbound listener for ${name} failed`, { code: safeCode(err) })
    }
  }

  // -- queue idle ---------------------------------------------------------

  #waitIdle() {
    if (this.pending() === 0) return Promise.resolve()
    return new Promise((resolve) => {
      this.#idleResolvers.push(resolve)
    })
  }

  #maybeIdle() {
    if (this.pending() !== 0) return
    this.#limiter.resetThrottle()
    for (const resolve of this.#idleResolvers.splice(0)) resolve()
  }

  // -- undelivered resume -------------------------------------------------

  async #resumeUndelivered() {
    let records
    try {
      records = await this.#store.readAll()
    } catch (err) {
      this.#log('warn', 'weixin undelivered read failed', { code: safeCode(err) })
      return
    }
    // `window-expired` records belong to the notify service (#77): resending
    // them here would bypass the 24h window check. They are summarized and
    // removed on the owner's next inbound instead.
    const mine = records.filter(
      (record) =>
        record.accountId === this.#accountId && record.reason !== 'window-expired',
    )
    if (mine.length === 0) return
    this.#log('info', 'weixin resuming undelivered messages', { count: mine.length })

    for (const record of mine) {
      if (this.#closed) return
      const textItem = record.items.find((item) => item?.type === 1)
      let result
      try {
        result = await this.#enqueueItems(
          { key: record.peer, toUserId: record.toUserId },
          record.items,
          {
            kind: textItem ? 'text' : 'media',
            runId: record.runId ?? undefined,
            text: textItem?.text_item?.text,
            contextToken: record.contextToken ?? undefined,
            clientId: record.clientId ?? undefined,
            recordId: record.id,
          },
        )
      } catch (err) {
        this.#log('warn', 'weixin undelivered resume failed', { code: safeCode(err) })
        continue
      }
      if (result.ok) {
        try {
          await this.#store.remove(record.id)
        } catch (err) {
          this.#log('warn', 'weixin undelivered cleanup failed', { code: safeCode(err) })
        }
      }
    }
  }

  // -- context tokens -----------------------------------------------------

  #contextToken(peer, toUserId) {
    if (this.#contextTokens.has(peer)) return this.#contextTokens.get(peer)
    const account = this.#account.raw
    if (typeof account.getContextToken === 'function') {
      try {
        const value = account.getContextToken(peer)
        if (typeof value === 'string' && value !== '') return value
      } catch {
        // fall through to the map
      }
    }
    const tokens = account.contextTokens ?? account.context_tokens
    if (tokens instanceof Map) {
      const value = tokens.get(peer) ?? tokens.get(toUserId)
      if (typeof value === 'string' && value !== '') return value
    } else if (tokens && typeof tokens === 'object') {
      const value = tokens[peer] ?? tokens[toUserId]
      if (typeof value === 'string' && value !== '') return value
    }
    return undefined
  }

  #rememberContextToken(peer, token) {
    if (typeof token !== 'string' || token === '') return
    this.#contextTokens.set(peer, token)
    const account = this.#account.raw
    if (typeof account.setContextToken === 'function') {
      try {
        account.setContextToken(peer, token)
        return
      } catch {
        // keep the in-memory copy
      }
    }
    const tokens = account.contextTokens ?? account.context_tokens
    if (tokens instanceof Map) {
      tokens.set(peer, token)
    } else if (tokens && typeof tokens === 'object') {
      tokens[peer] = token
    }
  }

  // -- streaming / turn lifecycle ----------------------------------------

  async #startTurn({ peer, runId } = {}) {
    const target = this.#target(peer)
    const existing = this.#turns.get(target.key)
    if (existing) {
      this.#turns.delete(target.key)
      this.#typing.stop(target.key)
      this.#clearTurnTimers(existing)
      void this.#finishTurn(existing, { stopTyping: false }).catch((err) => {
        this.#log('warn', 'weixin turn finalize failed', { code: safeCode(err) })
      })
    }

    const turn = this.#createTurn(target, runId)
    this.#turns.set(target.key, turn)
    this.#typing.start(target.key, target.toUserId)
    this.#armPlaceholder(turn)
  }

  #createTurn(target, runId) {
    return {
      key: target.key,
      toUserId: target.toUserId,
      runId: runId ?? null,
      lastFlushAt: this.#clock.now(),
      bodyEnded: false,
      buffer: '',
      chunksSent: 0,
      deferred: false,
      textStarted: false,
      placeholderSent: false,
      closed: false,
      placeholderTimer: null,
      flushTimer: null,
      flushing: null,
      flushAgain: false,
    }
  }

  #armPlaceholder(turn) {
    const { enabled, placeholderAfterMs } = this.#limits.streaming
    if (!enabled || placeholderAfterMs <= 0 || turn.placeholderSent) return
    turn.placeholderTimer = this.#clock.setTimeout(() => {
      turn.placeholderTimer = null
      if (turn.closed || turn.textStarted || turn.placeholderSent) return
      turn.placeholderSent = true
      const placeholder = this.#limits.streaming.placeholderText
      this.#enqueueItems(
        { key: turn.key, toUserId: turn.toUserId },
        [{ type: 1, text_item: { text: placeholder } }],
        { kind: 'placeholder', runId: turn.runId ?? undefined, text: placeholder },
      ).catch((err) => {
        this.#log('warn', 'weixin placeholder send failed', { code: safeCode(err) })
      })
    }, placeholderAfterMs)
  }

  #onDelta({ peer, text, runId } = {}) {
    if (typeof text !== 'string' || text === '') return
    const target = this.#target(peer)
    let turn = this.#turns.get(target.key)
    if (!turn) {
      turn = this.#createTurn(target, runId)
      this.#turns.set(target.key, turn)
      this.#typing.start(target.key, target.toUserId)
      this.#armPlaceholder(turn)
    }
    if (runId && turn.runId && runId !== turn.runId) return
    if (runId && !turn.runId) turn.runId = runId
    turn.textStarted = true
    if (turn.placeholderTimer) {
      this.#clock.clearTimeout(turn.placeholderTimer)
      turn.placeholderTimer = null
    }
    turn.buffer += text
    this.#scheduleFlush(turn)
  }

  #onTurnEnd({ peer } = {}) {
    const target = this.#target(peer)
    const turn = this.#turns.get(target.key)
    if (!turn) return
    turn.bodyEnded = true
    if (turn.placeholderTimer) {
      this.#clock.clearTimeout(turn.placeholderTimer)
      turn.placeholderTimer = null
    }
  }

  async #onTurnIdle({ peer } = {}) {
    const target = this.#target(peer)
    const turn = this.#turns.get(target.key)
    if (!turn) return
    await this.#finishTurn(turn)
  }

  async #finishTurn(turn, { stopTyping = true } = {}) {
    if (turn.closed) return
    turn.closed = true
    this.#clearTurnTimers(turn)
    while (turn.flushing) {
      await turn.flushing.catch(() => {})
    }
    await this.#flushTurn(turn, { final: true })
    if (stopTyping) this.#typing.stop(turn.key)
    if (this.#turns.get(turn.key) === turn) this.#turns.delete(turn.key)
  }

  #clearTurnTimers(turn) {
    if (turn.placeholderTimer) {
      this.#clock.clearTimeout(turn.placeholderTimer)
      turn.placeholderTimer = null
    }
    if (turn.flushTimer) {
      this.#clock.clearTimeout(turn.flushTimer)
      turn.flushTimer = null
    }
  }

  #scheduleFlush(turn) {
    if (turn.closed || !this.#limits.streaming.enabled) return
    if (turn.deferred) return
    const { maxChunksPerTurn, triggerChars, minIntervalMs } = this.#limits.streaming
    if (turn.chunksSent >= maxChunksPerTurn - 1) {
      turn.deferred = true
      return
    }
    if (textLength(turn.buffer) >= triggerChars || SENTENCE_END.test(turn.buffer)) {
      this.#requestFlush(turn)
      return
    }
    if (turn.flushTimer || turn.flushing) return
    const delay = Math.max(0, turn.lastFlushAt + minIntervalMs - this.#clock.now())
    turn.flushTimer = this.#clock.setTimeout(() => {
      turn.flushTimer = null
      this.#requestFlush(turn)
    }, delay)
  }

  #requestFlush(turn) {
    if (turn.closed || !this.#limits.streaming.enabled) return
    if (turn.flushing) {
      turn.flushAgain = true
      return
    }
    turn.flushing = (async () => {
      try {
        await this.#flushTurn(turn, { final: false })
      } catch (err) {
        this.#log('warn', 'weixin stream flush failed', { code: safeCode(err) })
      } finally {
        turn.flushing = null
        if (turn.flushAgain) {
          turn.flushAgain = false
          if (!turn.closed) this.#scheduleFlush(turn)
        }
      }
    })()
  }

  async #flushTurn(turn, { final }) {
    if (turn.flushTimer) {
      this.#clock.clearTimeout(turn.flushTimer)
      turn.flushTimer = null
    }
    if (turn.buffer === '') return

    const maxChars = this.#limits.text.maxChars
    const parts = splitText(turn.buffer, { maxChars })
    if (!final) {
      // Reserve the last chunk for the final merged segment (001 §5).
      const budget = this.#limits.streaming.maxChunksPerTurn - 1
      if (turn.chunksSent + parts.length > budget) {
        turn.deferred = true
        return
      }
    }

    turn.buffer = ''
    await Promise.all(
      parts.map((part) =>
        this.#enqueueItems(
          { key: turn.key, toUserId: turn.toUserId },
          [{ type: 1, text_item: { text: part } }],
          { kind: 'stream', runId: turn.runId ?? undefined, text: part },
        ),
      ),
    )
    turn.chunksSent += parts.length
    turn.lastFlushAt = this.#clock.now()

    if (!final && turn.buffer !== '') {
      if (turn.chunksSent >= this.#limits.streaming.maxChunksPerTurn - 1) {
        turn.deferred = true
      } else if (!turn.flushing) {
        this.#scheduleFlush(turn)
      } else {
        turn.flushAgain = true
      }
    }
  }

  // -- tool progress ------------------------------------------------------

  #sendToolProgress(payload = {}) {
    const phase = payload.phase === 'end' ? 'end' : 'start'
    const callId = payload.callId ?? payload.toolCallId ?? payload.tool_call_id
    if (typeof callId !== 'string' || callId === '') return Promise.resolve()
    const toolName =
      typeof payload.toolName === 'string' && payload.toolName !== ''
        ? payload.toolName
        : typeof payload.tool_name === 'string' && payload.tool_name !== ''
          ? payload.tool_name
          : 'tool'
    const now = this.#clock.now()
    const item =
      phase === 'start'
        ? {
            type: 11,
            create_time_ms: now,
            is_completed: false,
            tool_call_start_item: {
              tool_name: toolName,
              tool_call_id: callId,
            },
          }
        : {
            type: 12,
            create_time_ms: now,
            is_completed: true,
            tool_call_result_item: {
              tool_name: toolName,
              tool_call_id: callId,
              status: typeof payload.status === 'string' ? payload.status : 'unknown',
            },
          }
    const target = this.#target(payload.peer)
    return this.#enqueueItems(target, [item], {
      kind: 'tool-progress',
      runId: payload.runId,
    })
  }

  // -- peer/account helpers ----------------------------------------------

  #target(peer) {
    return resolveTarget(this.#account, peer)
  }
}

// -- helpers --------------------------------------------------------------

function normalizeAccount(account) {
  if (typeof account === 'string' && account !== '') {
    return { raw: { id: account }, id: account, owner: null, channelVersion: '2.4.10', botAgent: null }
  }
  if (!account || typeof account !== 'object') {
    throw new TypeError('createOutboundSender requires an account object or id')
  }
  const id = firstString(account.id, account.accountId, account.botId) ?? 'default'
  return {
    raw: account,
    id,
    owner:
      firstString(account.owner, account.ilinkUserId, account.userId, account.ownerId) ?? null,
    channelVersion: firstString(account.channelVersion, account.channel_version) ?? '2.4.10',
    botAgent: firstString(account.botAgent, account.bot_agent)?.slice(0, 256) ?? null,
  }
}

function resolveTarget(account, peer) {
  let raw = peer
  if (raw === undefined || raw === null || raw === '') raw = account.owner
  if (raw === undefined || raw === null || raw === '') {
    throw new TypeError('sendText/sendMedia requires a peer (or account.owner)')
  }

  if (typeof raw === 'object') {
    const toUserId = firstString(raw.toUserId, raw.peerUserId, raw.userId, raw.id)
    if (!toUserId) throw new TypeError('peer object requires peerUserId/toUserId')
    const accountId = firstString(raw.accountId, raw.account) ?? account.id
    return { key: `${accountId}:${toUserId}`, toUserId }
  }

  const value = String(raw)
  const separator = value.indexOf(':')
  if (separator > 0) {
    return { key: value, toUserId: value.slice(separator + 1) }
  }
  return { key: `${account.id}:${value}`, toUserId: value }
}

function normalizeLimits(limits = {}) {
  if (!limits || typeof limits !== 'object') throw new TypeError('limits must be an object')
  const rawRate = limits.rate ?? {}
  const rawRetry = limits.retry ?? {}
  const rate = { ...DEFAULT_LIMITS.rate, ...rawRate }
  if (rawRate.count === undefined && rawRate.limit !== undefined) rate.count = rawRate.limit
  const retry = { ...DEFAULT_LIMITS.retry, ...rawRetry }
  if (rawRetry.retries === undefined && rawRetry.times !== undefined) retry.retries = rawRetry.times
  const text = { ...DEFAULT_LIMITS.text, ...(limits.text ?? {}) }
  const streaming = { ...DEFAULT_LIMITS.streaming, ...(limits.streaming ?? {}) }
  const typing = { ...DEFAULT_LIMITS.typing, ...(limits.typing ?? {}) }

  assertPositiveInteger(rate.count, 'rate.count')
  assertPositiveInteger(rate.windowMs, 'rate.windowMs')
  assertNonNegativeInteger(rate.minIntervalMs, 'rate.minIntervalMs')
  assertNonNegativeInteger(retry.retries, 'retry.retries')
  assertPositiveInteger(retry.baseDelayMs, 'retry.baseDelayMs')
  assertPositiveInteger(retry.maxDelayMs, 'retry.maxDelayMs')
  assertPositiveInteger(text.maxChars, 'text.maxChars')
  assertNonNegativeInteger(streaming.minIntervalMs, 'streaming.minIntervalMs')
  assertPositiveInteger(streaming.triggerChars, 'streaming.triggerChars')
  assertPositiveInteger(streaming.maxChunksPerTurn, 'streaming.maxChunksPerTurn')
  assertNonNegativeInteger(streaming.placeholderAfterMs, 'streaming.placeholderAfterMs')
  assertNonNegativeInteger(typing.keepaliveMs, 'typing.keepaliveMs')

  return {
    rate,
    retry,
    text,
    streaming: {
      ...streaming,
      placeholderText:
        typeof streaming.placeholderText === 'string' && streaming.placeholderText !== ''
          ? streaming.placeholderText
          : DEFAULT_PLACEHOLDER_TEXT,
    },
    typing,
    undeliveredFile:
      typeof limits.undeliveredFile === 'string' && limits.undeliveredFile !== ''
        ? limits.undeliveredFile
        : null,
    maxUndelivered:
      Number.isSafeInteger(limits.maxUndelivered) && limits.maxUndelivered > 0
        ? limits.maxUndelivered
        : 1000,
  }
}

function createLog(logger) {
  const call = (fn, level, message, meta, target) => {
    try {
      fn.call(target, level, redact(message), meta)
    } catch {
      // logging must never break sending
    }
  }
  if (typeof logger === 'function') {
    return (level, message, meta) => call(logger, level, message, meta, undefined)
  }
  if (logger && typeof logger === 'object') {
    return (level, message, meta) => {
      const levelFn = logger[level]
      if (typeof levelFn === 'function') {
        try {
          levelFn.call(logger, redact(message), meta)
        } catch {
          // ignore
        }
      } else if (typeof logger.log === 'function') {
        call(logger.log, level, message, meta, logger)
      }
    }
  }
  return () => {}
}

function redact(value) {
  let text = String(value ?? '')
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***')
  text = text.replace(
    /("?(?:bot_token|context_token|aes_key|authorization)"?\s*[:=]\s*"?)[^\s",}]+/gi,
    '$1***',
  )
  return text.slice(0, 500)
}

function normalizeError(err) {
  const code =
    err?.code ?? err?.errcode ?? err?.ret ?? (err instanceof OutboundError ? err.code : null)
  return {
    code: String(code ?? 'UNKNOWN').slice(0, 80),
    message: redact(err?.errmsg ?? err?.message ?? err ?? 'send failed'),
  }
}

function isStaleToken(err) {
  for (const value of [err?.code, err?.ret, err?.errcode]) {
    if (value === -14 || value === '-14') return true
    if (typeof value === 'string' && value.toUpperCase() === 'STALE_TOKEN') return true
    if (typeof value === 'string' && value.toUpperCase() === '-14') return true
  }
  return false
}

function toInteger(value) {
  if (value === undefined || value === null || value === '') return 0
  const number = Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : 0
}

function safeCode(err) {
  return String(err?.code ?? err?.ret ?? err?.errcode ?? 'error').slice(0, 60)
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`)
  }
}

function assertNonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`)
  }
}

function aggregateResults(results) {
  const delivered = results.filter((result) => result.ok).length
  const queued = results.filter((result) => !result.ok && result.queued).length
  return {
    ok: results.length > 0 && delivered === results.length,
    segments: results.length,
    delivered,
    queued,
    messageIds: results.map((result) => result.messageId).filter(Boolean),
    errors: results
      .filter((result) => !result.ok)
      .map((result) => ({ ...result.error, reason: result.reason })),
  }
}
