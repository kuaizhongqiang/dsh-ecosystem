/**
 * Proactive notification service for dsh-weixin (issue #77, docs/001 §7).
 *
 * Three proactive sources share one path:
 *
 *   1. `wechat_send_text` / `wechat_send_media` from any dsh session;
 *   2. dsh `schedule` tasks that call those tools from their own session;
 *   3. optional event pushes (`turn/end`, agent error), off by default.
 *
 * Before any proactive send, the service checks the iLink 24h window from the
 * peer's `lastInboundAt`. Inside the window it delegates to #71's
 * `OutboundSender`; outside it writes a `reason: 'window-expired'` record to
 * the shared `undelivered.jsonl` without touching the network. The next
 * inbound updates `lastInboundAt`, then the host calls `deliverPending()`:
 * one summary is sent and the summarized records are removed, so the same
 * batch is never summarized twice.
 *
 * This module never builds an iLink request and never implements cron. The
 * plugin index (#68) owns account state and wiring; the settings page (#75)
 * reads the same `UndeliveredStore` through `sender.undelivered()`.
 */

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import {
  UndeliveredStore,
  defaultUndeliveredFile,
  resolveDshHome,
} from './outbound/undelivered.mjs'

export const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000
export const WINDOW_EXPIRED_REASON = 'window-expired'
export const DEFAULT_SUMMARY_MAX_RECORDS = 20
export const DEFAULT_SUMMARY_MAX_CHARS = 2_000
export const NOTIFY_STATE_VERSION = 1

/** Default per-peer notification flags: `$DSH_HOME/weixin/notify.json`. */
export function defaultNotifyFile(dshHome) {
  return join(resolveDshHome(dshHome), 'weixin', 'notify.json')
}

export const DEFAULT_NOTIFY_CONFIG = Object.freeze({
  enabled: true,
  windowMs: DEFAULT_WINDOW_MS,
  // 001 §7/§12: event pushes are opt-in; the owner can override turn-end
  // notifications per peer through `/notify on|off`.
  onTurnEnd: false,
  onError: false,
  summaryOnNextInbound: true,
  quietHours: null,
  summaryMaxRecords: DEFAULT_SUMMARY_MAX_RECORDS,
  summaryMaxChars: DEFAULT_SUMMARY_MAX_CHARS,
})

const MAX_TRACKED_RUNS = 200
const MAX_TRACKED_ERRORS = 200
const MAX_FAILURE_HINTS = 100
const MAX_TURNS = 100
const MAX_STATE_PEERS = 500

const PEM_BLOCK = /-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g
const SK_VALUE = /\bsk-[A-Za-z0-9_-]{8,}\b/g
const BEARER_VALUE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const SECRET_ASSIGNMENT =
  /\b((?:bot[_-]?)?token|authorization|api[_-]?key|secret|password|passwd)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi

const ITEM_LABELS = Object.freeze({
  2: '图片',
  3: '语音',
  4: '文件',
  5: '视频',
})

/**
 * Decide whether the proactive window is open (001 §7).
 *
 * `lastInboundAt` unknown (`null`) is reported as `unknown`; callers may still
 * attempt the send once and let the sender's own failure path queue it. A
 * timestamp exactly `windowMs` old is already expired.
 *
 * @param {object} input
 * @param {number|null|undefined} input.lastInboundAt
 * @param {number} [input.now]
 * @param {number} [input.windowMs]
 * @returns {{ state: 'open'|'expired'|'unknown', open: boolean|null,
 *   remainingMs: number|null, lastInboundAt: number|null, windowMs: number }}
 */
export function evaluateWindow({ lastInboundAt, now = Date.now(), windowMs = DEFAULT_WINDOW_MS } = {}) {
  const at = finiteNumber(now) ?? Date.now()
  const span =
    Number.isSafeInteger(windowMs) && windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS
  const last = finiteNumber(lastInboundAt)
  if (last === null) {
    return {
      state: 'unknown',
      open: null,
      remainingMs: null,
      lastInboundAt: null,
      windowMs: span,
    }
  }
  const remainingMs = last + span - at
  return {
    state: remainingMs > 0 ? 'open' : 'expired',
    open: remainingMs > 0,
    remainingMs: Math.max(0, Math.floor(remainingMs)),
    lastInboundAt: last,
    windowMs: span,
  }
}

/**
 * Parse `"23:00-07:00"` into minute offsets. Invalid values disable quiet
 * hours rather than guessing.
 *
 * @param {string|null|undefined} value
 * @returns {{ start: number, end: number, text: string } | null}
 */
export function parseQuietHours(value) {
  if (typeof value !== 'string') return null
  const match = value.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/)
  if (!match) return null
  const start = minuteOfDay(Number(match[1]), Number(match[2]))
  const end = minuteOfDay(Number(match[3]), Number(match[4]))
  if (start === null || end === null) return null
  return { start, end, text: value.trim() }
}

/**
 * Whether the host-local clock is inside the quiet period. The range may cross
 * midnight (`23:00-07:00`); `start === end` disables the period.
 *
 * @param {string|{start:number,end:number}|null|undefined} quietHours
 * @param {number} [at]
 * @returns {boolean}
 */
export function isQuietHours(quietHours, at = Date.now()) {
  const parsed =
    typeof quietHours === 'string'
      ? parseQuietHours(quietHours)
      : quietHours && Number.isSafeInteger(quietHours.start) && Number.isSafeInteger(quietHours.end)
        ? quietHours
        : null
  if (!parsed || parsed.start === parsed.end) return false
  const date = new Date(at)
  const minute = date.getHours() * 60 + date.getMinutes()
  if (!Number.isFinite(minute)) return false
  if (parsed.start < parsed.end) return minute >= parsed.start && minute < parsed.end
  return minute >= parsed.start || minute < parsed.end
}

/** Redact common credential shapes from an error/notice string. */
export function redactNoticeText(text, maxChars = 300) {
  if (typeof text !== 'string' || text === '') return ''
  let value = text
    .replace(PEM_BLOCK, '[REDACTED PEM]')
    .replace(SK_VALUE, '[REDACTED]')
    .replace(BEARER_VALUE, '$1 [REDACTED]')
    .replace(SECRET_ASSIGNMENT, '$1$2[REDACTED]')
    .replace(/\s*\n+\s*/g, ' ')
    .trim()
  if (value.length > maxChars) value = `${value.slice(0, Math.max(0, maxChars - 1))}…`
  return value
}

/**
 * One-line turn-completion notice. The final assistant text is optional and
 * excerpted because streaming may already have delivered the full answer.
 *
 * @param {object} input
 * @param {number} [input.turn]
 * @param {number} [input.durationMs]
 * @param {number} [input.toolCount]
 * @param {string} [input.text]
 * @param {number} [input.maxChars]
 * @returns {string}
 */
export function formatTurnEndNotice(input = {}) {
  const parts = []
  const turn = Number.isSafeInteger(input.turn) && input.turn >= 0 ? input.turn : null
  parts.push(turn === null ? '✅ 回合完成' : `✅ 回合 #${turn} 完成`)
  const duration = finiteNumber(input.durationMs)
  if (duration !== null && duration >= 0) parts.push(`用时 ${formatDuration(duration)}`)
  if (Number.isSafeInteger(input.toolCount) && input.toolCount > 0) {
    parts.push(`${input.toolCount} 个工具`)
  }
  let text = parts.join(' · ')
  const excerpt = excerptLine(input.text, 200)
  if (excerpt !== '') text += `\n${excerpt}`
  return truncate(text, positiveInteger(input.maxChars, DEFAULT_SUMMARY_MAX_CHARS))
}

/**
 * One-line agent error notice; error text is redacted and truncated.
 *
 * @param {object} input
 * @param {number} [input.turn]
 * @param {string|number} [input.code]
 * @param {string} [input.message]
 * @param {number} [input.maxChars]
 * @returns {string}
 */
export function formatErrorNotice(input = {}) {
  const turn = Number.isSafeInteger(input.turn) && input.turn >= 0 ? input.turn : null
  const label = turn === null ? '❌ 回合失败' : `❌ 回合 #${turn} 失败`
  const code = cleanCode(input.code)
  const detail = redactNoticeText(
    typeof input.message === 'string' ? input.message : '',
    300,
  )
  const suffix = [code, detail].filter((part) => part !== '').join(' · ')
  return truncate(
    suffix === '' ? label : `${label}：${suffix}`,
    positiveInteger(input.maxChars, DEFAULT_SUMMARY_MAX_CHARS),
  )
}

/**
 * One summary for records queued outside the window. The caller slices the
 * batch to `maxRecords`; `total` lets the footer mention the remaining ones.
 *
 * @param {object[]} records
 * @param {object} [options]
 * @param {number} [options.total]
 * @param {number} [options.windowMs]
 * @param {number} [options.maxChars]
 * @returns {string}
 */
export function formatPendingSummary(records, options = {}) {
  const list = Array.isArray(records) ? records : []
  const total = Number.isSafeInteger(options.total) && options.total >= list.length
    ? options.total
    : list.length
  const windowMs = Number.isSafeInteger(options.windowMs) && options.windowMs > 0
    ? options.windowMs
    : DEFAULT_WINDOW_MS
  const maxChars = positiveInteger(options.maxChars, DEFAULT_SUMMARY_MAX_CHARS)
  const lines = [
    `📬 有 ${total} 条主动消息超出 ${formatWindow(windowMs)} 窗口未送达，汇总如下：`,
  ]
  for (const [index, record] of list.entries()) {
    lines.push(`${index + 1}. ${formatStamp(record?.createdAt)} · ${excerptLine(recordText(record), 100)}`)
  }
  if (total > list.length) {
    lines.push(`…另有 ${total - list.length} 条，详见设置 → 微信 → 待送达。`)
  }
  lines.push('（补发汇总可在设置 → 微信 → 通知关闭）')
  return truncate(lines.join('\n'), maxChars)
}

/**
 * Per-peer notification flags. Only booleans/timestamps are persisted; this
 * file never contains message bodies or credentials.
 */
export class NotifyStateStore {
  #file
  #log
  #peers = new Map()
  #loadPromise = null
  #writeChain = Promise.resolve()

  /**
   * @param {object} [options]
   * @param {string|null} [options.file] - null = memory only (tests).
   * @param {(level: string, message: string, meta?: object) => void} [options.log]
   */
  constructor(options = {}) {
    this.#file =
      typeof options.file === 'string' && options.file !== '' ? resolve(options.file) : null
    this.#log = typeof options.log === 'function' ? options.log : () => {}
  }

  async load() {
    if (this.#loadPromise) return this.#loadPromise
    this.#loadPromise = (async () => {
      if (!this.#file) return
      let raw
      try {
        raw = await readFile(this.#file, 'utf8')
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          this.#log('warn', 'weixin notify state unreadable, starting empty', {
            code: err?.code ?? 'error',
          })
        }
        return
      }
      try {
        const data = JSON.parse(raw)
        const peers = data?.peers
        if (!peers || typeof peers !== 'object' || Array.isArray(peers)) return
        for (const [peer, value] of Object.entries(peers)) {
          if (typeof peer !== 'string' || peer === '') continue
          const entry = sanitizeStateEntry(value)
          if (entry) this.#peers.set(peer, entry)
        }
      } catch {
        this.#log('warn', 'weixin notify state is corrupt, starting empty')
      }
    })()
    return this.#loadPromise
  }

  async get(peer) {
    await this.load()
    const entry = this.#peers.get(peer)
    return entry ? { ...entry } : null
  }

  async set(peer, entry) {
    await this.load()
    if (typeof peer !== 'string' || peer === '') {
      throw new TypeError('notify state requires a peer key')
    }
    const sanitized = sanitizeStateEntry({ ...entry, updatedAt: entry?.updatedAt ?? Date.now() })
    if (!sanitized) throw new TypeError(`invalid notify state entry for ${peer}`)
    this.#peers.set(peer, sanitized)
    this.#trim()
    await this.#persistChain()
    return { ...sanitized }
  }

  async entries() {
    await this.load()
    return [...this.#peers.entries()].map(([peer, entry]) => [peer, { ...entry }])
  }

  async flush() {
    await this.load()
    await this.#persistChain()
  }

  #trim() {
    while (this.#peers.size > MAX_STATE_PEERS) {
      const oldest = [...this.#peers.entries()].sort(
        (a, b) => (a[1]?.updatedAt ?? 0) - (b[1]?.updatedAt ?? 0),
      )[0]
      if (!oldest) return
      this.#peers.delete(oldest[0])
    }
  }

  #persistChain() {
    if (!this.#file) return this.#writeChain
    this.#writeChain = this.#writeChain
      .then(() => this.#persist())
      .catch((err) => {
        // Losing a per-peer toggle is preferable to failing a message.
        this.#log('warn', 'weixin notify state persist failed', {
          code: err?.code ?? 'error',
        })
      })
    return this.#writeChain
  }

  async #persist() {
    if (!this.#file) return
    await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 })
    const body = JSON.stringify({
      version: NOTIFY_STATE_VERSION,
      peers: Object.fromEntries(this.#peers),
    })
    const tmp = `${this.#file}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${body}\n`, { encoding: 'utf8', mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => {})
    await rename(tmp, this.#file)
  }
}

/** Create the per-account notification service (docs/011-notify.md). */
export function createNotifyService(options = {}) {
  return new NotifyService(options)
}

export class NotifyService {
  #accountId
  #owner
  #config
  #sender
  #store
  #state
  #lastInboundAt
  #inboundOverrides = new Map()
  #peerForAgent
  #now
  #log
  #peerBySession = new Map()
  #turns = new Map()
  #notifiedRuns = new Set()
  #notifiedRunsOrder = []
  #notifiedErrors = new Set()
  #notifiedErrorsOrder = []
  #failureHints = new Map()
  #chains = new Map()
  #detachers = new Set()

  /**
   * @param {object} options
   * @param {object|string} options.account - `{ id, owner?, lastInboundAt? }`.
   * @param {object} options.sender - OutboundSender-like (`sendText`, `sendMedia`).
   * @param {UndeliveredStore} [options.store] - defaults to `sender.undeliveredStore`.
   * @param {string} [options.undeliveredFile] - fallback when no shared store exists.
   * @param {string} [options.dshHome]
   * @param {string} [options.stateFile] - defaults to `$DSH_HOME/weixin/notify.json`.
   * @param {(peer: string) => number|null} [options.lastInboundAt]
   * @param {(agent: object) => string|undefined} [options.peerForAgent]
   * @param {object} [options.config]
   * @param {() => number} [options.now]
   * @param {Function|object} [options.logger]
   */
  constructor(options = {}) {
    const account = normalizeAccount(options.account)
    this.#accountId = account.id
    this.#owner = account.owner
    if (!options.sender || typeof options.sender.sendText !== 'function') {
      throw new TypeError('createNotifyService requires sender.sendText')
    }
    if (options.sender.sendMedia !== undefined && typeof options.sender.sendMedia !== 'function') {
      throw new TypeError('sender.sendMedia must be a function when provided')
    }
    this.#sender = options.sender
    this.#now = typeof options.now === 'function' ? options.now : Date.now
    this.#log = createLog(options.logger)
    this.#config = normalizeConfig(options.config)
    this.#store = resolveStore(options, this.#sender, this.#log)

    const stateFile =
      options.stateFile === null
        ? null
        : options.stateFile ?? defaultNotifyFile(options.dshHome)
    this.#state = new NotifyStateStore({ file: stateFile, log: this.#log })

    this.#lastInboundAt = resolveLastInbound(account, options.lastInboundAt)
    this.#peerForAgent =
      typeof options.peerForAgent === 'function' ? options.peerForAgent : null
  }

  get accountId() {
    return this.#accountId
  }

  get config() {
    return { ...this.#config }
  }

  get store() {
    return this.#store
  }

  /** Await the persisted per-peer flags (safe to call repeatedly). */
  ready() {
    return this.#state.load()
  }

  /**
   * Window state for a peer (or the account owner when omitted).
   * @param {string|object} [peer]
   * @param {number} [at]
   */
  window(peer, at = this.#now()) {
    const target = this.#target(peer)
    return evaluateWindow({
      lastInboundAt: this.#readLastInbound(target.key),
      now: at,
      windowMs: this.#config.windowMs,
    })
  }

  /**
   * Proactive text send. Inside the window this is exactly
   * `sender.sendText(peer, text)`; outside it queues a `window-expired`
   * record and returns `queued: true` without an iLink request.
   *
   * @param {string|object} peer
   * @param {string} text
   * @param {object} [options]
   * @param {boolean} [options.force] - skip the window check (tests/owner override).
   * @param {boolean} [options.queue] - queue when outside the window (default true).
   * @param {boolean} [options.respectQuietHours]
   * @param {string} [options.source]
   */
  sendText(peer, text, options = {}) {
    if (typeof text !== 'string' || text.trim() === '') {
      return Promise.reject(new TypeError('notify sendText requires non-empty text'))
    }
    return this.#send(peer, [textItem(text)], { ...options, text })
  }

  /**
   * Proactive media send (`item` is already built/uploaded by #72).
   * @param {string|object} peer
   * @param {object} item
   * @param {object} [options]
   */
  sendMedia(peer, item, options = {}) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return Promise.reject(new TypeError('notify sendMedia requires one item object'))
    }
    if (!Number.isSafeInteger(item.type)) {
      return Promise.reject(new TypeError('notify sendMedia item requires an integer type'))
    }
    return this.#send(peer, [item], { ...options, text: '' })
  }

  /**
   * `window-expired` records for this account, oldest first.
   * @param {string|object} [peer] - omit for every peer of the account.
   * @returns {Promise<object[]>}
   */
  async pending(peer) {
    let records
    try {
      records = await this.#store.readAll()
    } catch (err) {
      this.#log('warn', 'weixin notify pending read failed', { code: safeCode(err) })
      return []
    }
    const target = peer === undefined ? null : this.#target(peer)
    return records
      .filter((record) => record.accountId === this.#accountId)
      .filter((record) => record.reason === WINDOW_EXPIRED_REASON)
      .filter((record) => target === null || record.peer === target.key)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  }

  /**
   * Deliver one summary for this peer's over-window records. Call after the
   * inbound pipeline updates `lastInboundAt` and only for allowed peers.
   *
   * Dedupe: summarized records are removed, so a second call (or a rapid
   * second inbound) cannot summarize them again. If the sender enqueues the
   * summary itself, the originals are removed too: the summary is now the
   * only queued item.
   *
   * @param {string|object} peer
   * @returns {Promise<object>}
   */
  deliverPending(peer) {
    const target = this.#target(peer)
    if (!this.#config.enabled) return Promise.resolve({ skipped: 'disabled', count: 0 })
    if (!this.#config.summaryOnNextInbound) {
      return this.pending(target.key).then((records) => ({
        skipped: 'disabled',
        count: records.length,
      }))
    }
    return this.#run(target.key, async () => {
      const records = await this.pending(target.key)
      if (records.length === 0) {
        return { count: 0, delivered: false, skipped: 'no-pending' }
      }
      const window = this.window(target.key)
      if (window.state === 'expired') {
        return { count: records.length, delivered: false, skipped: 'window-closed' }
      }
      const plan = records.slice(0, this.#config.summaryMaxRecords)
      const text = formatPendingSummary(plan, {
        total: records.length,
        windowMs: this.#config.windowMs,
        maxChars: this.#config.summaryMaxChars,
      })
      let result
      try {
        result = await this.#sender.sendText(target.key, text)
      } catch (err) {
        this.#log('warn', 'weixin notify summary send failed', { code: safeCode(err) })
        return {
          count: plan.length,
          delivered: false,
          queued: false,
          error: normalizeError(err),
        }
      }
      if (result?.ok || result?.queued) {
        const removed = await this.#removeAll(plan)
        this.#log(
          result?.ok ? 'info' : 'warn',
          result?.ok ? 'weixin notify summary delivered' : 'weixin notify summary queued',
          { count: plan.length, removed },
        )
        return {
          count: plan.length,
          total: records.length,
          delivered: result?.ok === true,
          queued: result?.queued === true,
          removed,
          text,
        }
      }
      return {
        count: plan.length,
        total: records.length,
        delivered: false,
        queued: false,
        error: result?.error ?? result?.errors?.[0] ?? null,
      }
    })
  }

  /**
   * Record an inbound timestamp in memory. The account service (#68) owns the
   * persisted `lastInboundAt`; calling this keeps the window check correct even
   * before the next persistence round-trip. Call it before `deliverPending()`
   * for the same peer.
   *
   * @param {string|object} peer
   * @param {number} [at]
   */
  markInbound(peer, at = this.#now()) {
    const value = finiteNumber(at)
    if (value === null) throw new TypeError('markInbound requires a timestamp')
    const target = this.#target(peer)
    this.#inboundOverrides.set(target.key, value)
    return value
  }

  /** Read the per-peer override, falling back to `config.onTurnEnd`. */
  async isTurnEndNotifyEnabled(peer) {
    const target = this.#target(peer)
    const entry = await this.#state.get(target.key)
    return typeof entry?.onTurnEnd === 'boolean' ? entry.onTurnEnd : this.#config.onTurnEnd
  }

  /** Persist the `/notify on|off` choice for one peer. */
  async setTurnEndNotify(peer, enabled) {
    const target = this.#target(peer)
    const value = enabled === true
    await this.#state.set(target.key, { onTurnEnd: value, updatedAt: this.#now() })
    return value
  }

  /**
   * Send the optional turn-completion notice. `reason` from the bridge's
   * `turn-end` event suppresses success notices for failed/aborted turns
   * (the error path handles those).
   *
   * @param {object} payload
   * @param {string} payload.peer
   * @param {number} [payload.turn]
   * @param {string} [payload.runId]
   * @param {string} [payload.reason]
   * @param {number} [payload.durationMs]
   * @param {number} [payload.toolCount]
   * @param {string} [payload.text]
   */
  async notifyTurnEnd(payload = {}) {
    if (!payload || typeof payload !== 'object' || !payload.peer) {
      return { skipped: 'no-peer' }
    }
    const target = this.#target(payload.peer)
    if (!(await this.isTurnEndNotifyEnabled(target.key))) {
      return { skipped: 'disabled' }
    }
    if (payload.reason === 'error' || payload.reason === 'aborted') {
      return { skipped: 'not-completed' }
    }
    const runKey = `${target.key}\0${payload.runId ?? payload.turn ?? ''}`
    if (!this.#markOnce(this.#notifiedRuns, this.#notifiedRunsOrder, runKey, MAX_TRACKED_RUNS)) {
      return { skipped: 'duplicate' }
    }
    const text = formatTurnEndNotice({
      turn: payload.turn,
      durationMs: payload.durationMs,
      toolCount: payload.toolCount,
      text: payload.text,
      maxChars: this.#config.summaryMaxChars,
    })
    return this.sendText(target.key, text, {
      respectQuietHours: true,
      source: 'turn-end',
    })
  }

  /**
   * Send the optional agent-error notice. Non-Weixin agents are ignored; the
   * peer is resolved from the bridge's session mapping (or `peerForAgent`).
   *
   * @param {object} payload
   * @param {object} payload.agent
   * @param {number} [payload.turn]
   * @param {number} [payload.step]
   * @param {unknown} [payload.code]
   * @param {string} [payload.message]
   */
  async notifyError(payload = {}) {
    if (!this.#config.onError) return { skipped: 'disabled' }
    if (!payload || typeof payload !== 'object') return { skipped: 'no-peer' }
    const peer = payload.peer ?? this.#peerFor(payload.agent)
    if (!peer) return { skipped: 'not-weixin' }
    const errorKey = `${peer}\0${payload.turn ?? ''}\0${payload.step ?? ''}`
    if (!this.#markOnce(this.#notifiedErrors, this.#notifiedErrorsOrder, errorKey, MAX_TRACKED_ERRORS)) {
      return { skipped: 'duplicate' }
    }
    const text = formatErrorNotice({
      turn: payload.turn,
      code: payload.code,
      message: payload.message,
      maxChars: this.#config.summaryMaxChars,
    })
    return this.sendText(peer, text, { respectQuietHours: true, source: 'error' })
  }

  /**
   * Subscribe to the session bridge (006 §4). Tracks the final assistant text
   * and tool count per turn, then calls `notifyTurnEnd` on `turn-idle`.
   * Returns an unsubscribe function.
   *
   * @param {object} bridge - `bridge.on(name, handler)`.
   */
  attachBridge(bridge) {
    if (!bridge || typeof bridge.on !== 'function') {
      throw new TypeError('attachBridge requires bridge.on(name, handler)')
    }
    const names = [
      'session-opened',
      'session-rotated',
      'turn-start',
      'assistant-end',
      'tool-progress',
      'turn-end',
      'turn-idle',
    ]
    const offs = names.map((name) =>
      bridge.on(name, (payload) => {
        try {
          this.#onBridgeEvent(name, payload)
        } catch (err) {
          this.#log('warn', `weixin notify bridge listener failed: ${name}`, {
            code: safeCode(err),
          })
        }
      }),
    )
    const detach = () => {
      for (const off of offs) {
        if (typeof off === 'function') off()
      }
      this.#detachers.delete(detach)
    }
    this.#detachers.add(detach)
    return detach
  }

  /**
   * Subscribe to dsh agent events. `agent/error` is the emit event for a
   * failed turn; `agent/request-error` is a retry waterfall, so this listener
   * only records the structured failure and never returns a retry action.
   *
   * @param {object} ctx - Cordis context with `on(name, handler)`.
   */
  attachContext(ctx) {
    if (!ctx || typeof ctx.on !== 'function') {
      throw new TypeError('attachContext requires ctx.on(name, handler)')
    }
    const offs = [
      ctx.on('agent/request-error', (payload) => {
        try {
          this.#rememberFailure(payload)
        } catch (err) {
          this.#log('warn', 'weixin notify failure hint failed', { code: safeCode(err) })
        }
      }),
      ctx.on('agent/error', (payload) => {
        this.#onAgentError(payload).catch((err) => {
          this.#log('warn', 'weixin notify error push failed', { code: safeCode(err) })
        })
      }),
    ]
    const detach = () => {
      for (const off of offs) {
        if (typeof off === 'function') off()
      }
      this.#detachers.delete(detach)
    }
    this.#detachers.add(detach)
    return detach
  }

  /** Detach listeners and flush per-peer state. */
  async close() {
    for (const detach of [...this.#detachers]) {
      try {
        detach()
      } catch {
        // ignore
      }
    }
    this.#detachers.clear()
    await this.#state.flush()
  }

  // -- internals ---------------------------------------------------------

  async #send(peer, items, options) {
    const target = this.#target(peer)
    if (!this.#config.enabled) return disabledResult()
    if (
      options.respectQuietHours === true &&
      isQuietHours(this.#config.quietHours, this.#now())
    ) {
      return {
        ok: false,
        segments: 0,
        delivered: 0,
        queued: 0,
        messageIds: [],
        errors: [{ code: 'QUIET_HOURS', message: 'quiet hours are active' }],
        suppressed: 'quiet-hours',
      }
    }
    const window = this.window(target.key)
    if (window.state === 'expired' && options.force !== true) {
      if (options.queue === false) return windowExpiredResult(false)
      try {
        await this.#enqueue(target, items)
      } catch (err) {
        this.#log('warn', 'weixin notify queue write failed', { code: safeCode(err) })
        return {
          ok: false,
          segments: 0,
          delivered: 0,
          queued: 0,
          messageIds: [],
          errors: [{ code: 'QUEUE_WRITE_FAILED', message: 'could not persist the over-window message' }],
          reason: WINDOW_EXPIRED_REASON,
        }
      }
      this.#log('warn', 'weixin notify queued outside window', {
        peer: maskPeer(target.key),
        source: options.source ?? 'proactive',
      })
      return windowExpiredResult(true)
    }
    if (items.length === 1 && items[0]?.type === 1 && typeof options.text === 'string') {
      return this.#sender.sendText(target.key, options.text)
    }
    if (typeof this.#sender.sendMedia !== 'function') {
      throw new TypeError('sender does not support media')
    }
    return this.#sender.sendMedia(target.key, items[0])
  }

  #enqueue(target, items) {
    return this.#store.append({
      accountId: this.#accountId,
      peer: target.key,
      toUserId: target.toUserId,
      items,
      contextToken: null,
      clientId: null,
      runId: null,
      reason: WINDOW_EXPIRED_REASON,
      attempts: 0,
      createdAt: this.#now(),
      lastError: {
        code: 'WINDOW_EXPIRED',
        message: `no inbound for more than ${formatWindow(this.#config.windowMs)}`,
      },
    })
  }

  async #removeAll(records) {
    let removed = 0
    for (const record of records) {
      try {
        if (await this.#store.remove(record.id)) removed += 1
      } catch (err) {
        this.#log('warn', 'weixin notify summary cleanup failed', { code: safeCode(err) })
      }
    }
    return removed
  }

  #readLastInbound(peer) {
    if (this.#inboundOverrides.has(peer)) return this.#inboundOverrides.get(peer)
    try {
      const value = this.#lastInboundAt(peer)
      return finiteNumber(value)
    } catch (err) {
      this.#log('warn', 'weixin notify lastInboundAt failed', { code: safeCode(err) })
      return null
    }
  }

  #target(peer) {
    return resolvePeer(this.#accountId, this.#owner, peer)
  }

  #peerFor(agent) {
    if (this.#peerForAgent) {
      try {
        const peer = this.#peerForAgent(agent)
        if (typeof peer === 'string' && peer !== '') return peer
      } catch (err) {
        this.#log('warn', 'weixin notify peerForAgent failed', { code: safeCode(err) })
      }
    }
    const sessionId = agent?.session?.id
    return sessionId ? this.#peerBySession.get(sessionId) : undefined
  }

  #onBridgeEvent(name, payload) {
    if (!payload || typeof payload !== 'object') return
    if (typeof payload.sessionId === 'string' && typeof payload.peer === 'string') {
      this.#peerBySession.set(payload.sessionId, payload.peer)
    }
    switch (name) {
      case 'session-rotated':
        if (typeof payload.oldSessionId === 'string') {
          this.#peerBySession.delete(payload.oldSessionId)
        }
        break
      case 'turn-start':
        this.#turnState(payload)
        break
      case 'assistant-end': {
        if (typeof payload.text !== 'string' || payload.text.trim() === '') break
        const state = this.#turnState(payload)
        if (state.texts.at(-1) !== payload.text) {
          state.texts.push(payload.text.slice(0, 2_000))
          if (state.texts.length > 3) state.texts.splice(0, state.texts.length - 3)
        }
        break
      }
      case 'tool-progress':
        if (payload.phase === 'end') {
          const state = this.#turnState(payload)
          if (typeof payload.callId === 'string' && payload.callId !== '') {
            state.tools.add(payload.callId)
          }
        }
        break
      case 'turn-end': {
        const state = this.#turnState(payload)
        state.reason = typeof payload.reason === 'string' ? payload.reason : state.reason
        break
      }
      case 'turn-idle': {
        const key = turnKey(payload)
        const state = this.#turns.get(key) ?? this.#turnState(payload)
        this.#turns.delete(key)
        void this.notifyTurnEnd({
          peer: payload.peer,
          sessionId: payload.sessionId,
          runId: payload.runId,
          turn: payload.turn,
          reason: state.reason,
          durationMs: state.startedAt === null ? undefined : this.#now() - state.startedAt,
          toolCount: state.tools.size,
          text: state.texts.join('\n'),
        }).catch((err) => {
          this.#log('warn', 'weixin notify turn-end push failed', { code: safeCode(err) })
        })
        break
      }
      default:
        break
    }
  }

  #turnState(payload) {
    const key = turnKey(payload)
    let state = this.#turns.get(key)
    if (state) return state
    state = { startedAt: this.#now(), texts: [], tools: new Set(), reason: null }
    this.#turns.set(key, state)
    while (this.#turns.size > MAX_TURNS) {
      const oldest = this.#turns.keys().next().value
      if (oldest === undefined) break
      this.#turns.delete(oldest)
    }
    return state
  }

  #rememberFailure(payload) {
    const sessionId = payload?.agent?.session?.id
    if (!sessionId) return
    const key = `${sessionId}\0${payload.turn ?? ''}\0${payload.step ?? ''}`
    const failure = payload.failure ?? {}
    this.#failureHints.set(key, {
      code: cleanCode(failure.code),
      message: typeof failure.message === 'string' ? failure.message : '',
    })
    while (this.#failureHints.size > MAX_FAILURE_HINTS) {
      const oldest = this.#failureHints.keys().next().value
      if (oldest === undefined) break
      this.#failureHints.delete(oldest)
    }
  }

  async #onAgentError(payload) {
    const agent = payload?.agent
    const peer = this.#peerFor(agent)
    if (!peer) return { skipped: 'not-weixin' }
    const sessionId = agent?.session?.id
    const hintKey =
      sessionId === undefined ? null : `${sessionId}\0${payload.turn ?? ''}\0${payload.step ?? ''}`
    const hint = hintKey === null ? null : this.#failureHints.get(hintKey)
    if (hintKey !== null) this.#failureHints.delete(hintKey)
    return this.notifyError({
      peer,
      turn: payload.turn,
      step: payload.step,
      code: hint?.code || errorCode(payload.error),
      message: hint?.message || errorMessage(payload.error),
    })
  }

  #markOnce(set, order, key, limit) {
    if (set.has(key)) return false
    set.add(key)
    order.push(key)
    while (order.length > limit) {
      const oldest = order.shift()
      if (oldest !== undefined) set.delete(oldest)
    }
    return true
  }

  #run(peer, operation) {
    const previous = this.#chains.get(peer) ?? Promise.resolve()
    const run = previous.then(operation, operation)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    this.#chains.set(peer, settled)
    return run.finally(() => {
      if (this.#chains.get(peer) === settled) this.#chains.delete(peer)
    })
  }
}

// -- helpers --------------------------------------------------------------

function normalizeConfig(value) {
  const source = value && typeof value === 'object' ? value : {}
  return {
    enabled: source.enabled !== false,
    windowMs:
      Number.isSafeInteger(source.windowMs) && source.windowMs > 0
        ? source.windowMs
        : DEFAULT_NOTIFY_CONFIG.windowMs,
    onTurnEnd: source.onTurnEnd === true,
    onError: source.onError === true,
    summaryOnNextInbound: source.summaryOnNextInbound !== false,
    quietHours: parseQuietHours(source.quietHours),
    summaryMaxRecords: positiveInteger(
      source.summaryMaxRecords,
      DEFAULT_NOTIFY_CONFIG.summaryMaxRecords,
    ),
    summaryMaxChars: positiveInteger(
      source.summaryMaxChars,
      DEFAULT_NOTIFY_CONFIG.summaryMaxChars,
    ),
  }
}

function normalizeAccount(account) {
  if (typeof account === 'string' && account !== '') {
    return { id: account, owner: null, lastInboundAt: null }
  }
  if (!account || typeof account !== 'object') {
    throw new TypeError('createNotifyService requires an account object or id')
  }
  const id = firstString(account.id, account.accountId, account.botId)
  if (!id) throw new TypeError('notify account requires an id')
  return {
    id,
    owner: firstString(account.owner, account.ilinkUserId, account.userId, account.ownerId),
    lastInboundAt: account.lastInboundAt,
  }
}

function resolveStore(options, sender, log) {
  if (options.store) {
    if (
      typeof options.store.append !== 'function' ||
      typeof options.store.readAll !== 'function' ||
      typeof options.store.remove !== 'function'
    ) {
      throw new TypeError('options.store must provide append()/readAll()/remove()')
    }
    return options.store
  }
  if (sender.undeliveredStore) return sender.undeliveredStore
  return new UndeliveredStore({
    file:
      typeof options.undeliveredFile === 'string' && options.undeliveredFile !== ''
        ? options.undeliveredFile
        : defaultUndeliveredFile(options.dshHome),
    log,
  })
}

function resolveLastInbound(account, override) {
  if (typeof override === 'function') return override
  if (typeof account.lastInboundAt === 'function') return account.lastInboundAt
  if (finiteNumber(account.lastInboundAt) !== null) {
    const fixed = finiteNumber(account.lastInboundAt)
    return () => fixed
  }
  return () => null
}

function resolvePeer(accountId, owner, peer) {
  let raw = peer
  if (raw === undefined || raw === null || raw === '') raw = owner
  if (raw === undefined || raw === null || raw === '') {
    throw new TypeError('notify send requires a peer (or account.owner)')
  }
  if (typeof raw === 'object') {
    const toUserId = firstString(raw.toUserId, raw.peerUserId, raw.userId, raw.id)
    if (!toUserId) throw new TypeError('notify peer object requires peerUserId/toUserId')
    const id = firstString(raw.accountId, raw.account) ?? accountId
    if (id !== accountId) {
      throw new TypeError('notify peer account does not match the service account')
    }
    return { key: `${id}:${toUserId}`, toUserId }
  }
  const value = String(raw)
  const separator = value.indexOf(':')
  if (separator > 0) {
    return { key: value, toUserId: value.slice(separator + 1) }
  }
  return { key: `${accountId}:${value}`, toUserId: value }
}

function sanitizeStateEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const sanitized = {}
  if (typeof entry.onTurnEnd === 'boolean') sanitized.onTurnEnd = entry.onTurnEnd
  sanitized.updatedAt = Number.isSafeInteger(entry.updatedAt) ? entry.updatedAt : 0
  return sanitized
}

function textItem(text) {
  return { type: 1, text_item: { text } }
}

function windowExpiredResult(queued) {
  return {
    ok: false,
    segments: 0,
    delivered: 0,
    queued: queued ? 1 : 0,
    messageIds: [],
    errors: [
      {
        code: 'WINDOW_EXPIRED',
        message: 'the proactive send window has expired',
        reason: WINDOW_EXPIRED_REASON,
      },
    ],
    reason: WINDOW_EXPIRED_REASON,
  }
}

function disabledResult() {
  return {
    ok: false,
    segments: 0,
    delivered: 0,
    queued: 0,
    messageIds: [],
    errors: [{ code: 'DISABLED', message: 'Weixin notifications are disabled' }],
  }
}

function recordText(record) {
  const items = Array.isArray(record?.items) ? record.items : []
  for (const item of items) {
    const text = item?.text_item?.text
    if (typeof text === 'string' && text.trim() !== '') return text
  }
  for (const item of items) {
    const label = ITEM_LABELS[item?.type]
    if (label) return `[${label}]`
  }
  return '[无文本内容]'
}

function excerptLine(value, maxChars) {
  if (typeof value !== 'string') return ''
  const line = value.replace(/\s+/g, ' ').trim()
  if (line === '') return ''
  return line.length > maxChars ? `${line.slice(0, Math.max(0, maxChars - 1))}…` : line
}

function truncate(text, maxChars) {
  if (typeof text !== 'string') return ''
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1))}…` : text
}

function formatDuration(ms) {
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1).replace(/\.0$/, '')}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1_000)
  return `${minutes}m${seconds === 0 ? '' : `${seconds}s`}`
}

function formatWindow(ms) {
  if (ms >= 24 * 60 * 60 * 1000 && ms % (24 * 60 * 60 * 1000) === 0) {
    return `${ms / (60 * 60 * 1000)}h`
  }
  if (ms >= 60 * 60 * 1000 && ms % (60 * 60 * 1000) === 0) {
    return `${ms / (60 * 60 * 1000)}h`
  }
  if (ms >= 60 * 1_000 && ms % (60 * 1_000) === 0) return `${ms / (60 * 1_000)}min`
  return `${Math.round(ms / 1_000)}s`
}

function formatStamp(ms) {
  const value = finiteNumber(ms)
  if (value === null) return '未知时间'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '未知时间'
  const pad = (number) => String(number).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function minuteOfDay(hour, minute) {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null
  return hour * 60 + minute
}

function turnKey(payload) {
  return `${payload?.sessionId ?? payload?.peer ?? ''}\0${payload?.runId ?? payload?.turn ?? ''}`
}

function errorCode(error) {
  if (error && typeof error === 'object') {
    return cleanCode(error.code ?? error.failure?.code ?? error.name)
  }
  return 'AGENT_ERROR'
}

function errorMessage(error) {
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string' && error.message !== '') return error.message
    if (typeof error.failure?.message === 'string') return error.failure.message
  }
  if (typeof error === 'string') return error
  return '未知错误'
}

function cleanCode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value.trim() !== '') return value.trim().slice(0, 80)
  return ''
}

function normalizeError(err) {
  return {
    code: safeCode(err),
    message: redactNoticeText(String(err?.message ?? err ?? 'send failed'), 300),
  }
}

function safeCode(err) {
  const code = err?.code ?? err?.ret ?? err?.errcode ?? err?.name
  return typeof code === 'string' || typeof code === 'number' ? String(code).slice(0, 60) : 'error'
}

function maskPeer(peer) {
  if (typeof peer !== 'string') return ''
  const separator = peer.indexOf(':')
  const user = separator >= 0 ? peer.slice(separator + 1) : peer
  const at = user.indexOf('@')
  const prefix = at >= 0 ? user.slice(0, at) : user
  return `${prefix.slice(0, 4)}***${at >= 0 ? user.slice(at) : ''}`
}

function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  return null
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

function createLog(logger) {
  const call = (fn, level, message, meta, target) => {
    try {
      fn.call(target, level, message, meta)
    } catch {
      // logging must never break notification delivery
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
          levelFn.call(logger, level, message, meta)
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
