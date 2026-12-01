/**
 * Owner approval answerer for Weixin (issue #76, docs/003-security.md §3.1).
 *
 * Danger: a Weixin peer drives a full local agent. Before a tool action that
 * the approval seam marks `ask`, this module sends the owner one Weixin message
 * with a 6-digit one-time code bound to the tool call. The owner answers with
 * `/approve <code>` or `/deny <code>`; the command layer routes that answer
 * back through `answer()`.
 *
 * The answerer is registered in the session bridge's `setup(agentCtx, agent)`,
 * so its `approval/request` listener is agent-scoped: it only answers for the
 * Weixin-origin agent it was attached to, never for a web session.
 *
 * Fail closed: timeout, wrong code, replay, non-owner reply, send failure,
 * plugin unload and any internal error all resolve `'rejected'`. Only a
 * matching live code plus `/approve` from the owner resolves `'allowed-once'`.
 * Three consecutive timeouts in one turn cancel the turn and tell the owner.
 *
 * Boundary: this module never calls iLink and never builds a request; it sends
 * through the injected `send(peer, text)` (normally `OutboundSender.sendText`).
 */

import { randomInt } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDshHome } from './bridge/state.mjs'

export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000
export const DEFAULT_MAX_ASKS_PER_TURN = 3
export const DEFAULT_MAX_CONSECUTIVE_TIMEOUTS = 3
export const DEFAULT_MAX_REASON_CHARS = 200
export const APPROVAL_CODE_LENGTH = 6
export const TIMEOUT_CANCEL_TEXT = '已停止：审批超时'

const USED_CODE_LIMIT = 256
const CODE_ATTEMPTS = 50
const PEM_BLOCK = /-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g
const SECRET_ASSIGNMENT =
  /\b((?:bot[_-]?)?token|authorization|api[_-]?key|secret|password|passwd)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi
const BEARER_VALUE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const SK_VALUE = /\bsk-[A-Za-z0-9_-]{8,}/g

/** Default audit sink: `$DSH_HOME/weixin/logs/audit.jsonl` (003 §5). */
export function defaultAuditFile(dshHome) {
  return join(resolveDshHome(dshHome), 'weixin', 'logs', 'audit.jsonl')
}

/** One fresh 6-digit numeric code (`000000`..`999999`). */
export function generateApprovalCode(random = randomInt) {
  return String(random(0, 1_000_000)).padStart(APPROVAL_CODE_LENGTH, '0')
}

/** Accept a string/number code only when it is exactly six digits. */
export function normalizeApprovalCode(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value).padStart(APPROVAL_CODE_LENGTH, '0').slice(-APPROVAL_CODE_LENGTH)
  }
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return /^\d{6}$/.test(trimmed) ? trimmed : ''
}

function cleanLabel(value, maxChars) {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return clean.length > maxChars ? `${clean.slice(0, Math.max(0, maxChars - 1))}…` : clean
}

/**
 * Redact common credential shapes and truncate an approval reason.
 *
 * The approval message may carry a hook's reason string but never a full
 * command or path beyond the 200-character presentation cut (003 §3).
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function redactApprovalText(text, maxChars = DEFAULT_MAX_REASON_CHARS) {
  if (typeof text !== 'string' || text === '') return ''
  const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_REASON_CHARS
  let value = text
    .replace(PEM_BLOCK, '[REDACTED PEM]')
    .replace(SK_VALUE, '[REDACTED]')
    .replace(BEARER_VALUE, '$1 [REDACTED]')
    .replace(SECRET_ASSIGNMENT, '$1$2[REDACTED]')
    .replace(/\s*\n+\s*/g, ' ')
    .trim()
  if (value.length > limit) value = `${value.slice(0, Math.max(0, limit - 1))}…`
  return value
}

/**
 * The one owner-facing approval prompt (003 §3 format).
 *
 * @param {object} input
 * @param {string} input.toolName
 * @param {string} input.summary - already redacted/truncated reason.
 * @param {string} input.code
 * @param {number} [input.timeoutMs]
 * @returns {string}
 */
export function formatApprovalMessage({
  toolName,
  summary,
  code,
  timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
}) {
  const name = cleanLabel(toolName, 80) || '未知工具'
  const detail = summary === '' ? '（未提供说明）' : summary
  const seconds =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.round(timeoutMs / 1000)) : 60
  return `🔐 ${name}：${detail}\n回复 /approve ${code} 或 /deny ${code}（${seconds}s 内有效）`
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function ownerFromPeer(peer) {
  const index = typeof peer === 'string' ? peer.indexOf(':') : -1
  return index >= 0 ? peer.slice(index + 1) : ''
}

function defaultCancelTurn(agent) {
  if (agent && typeof agent.cancel === 'function') agent.cancel({ kind: 'user' })
}

/**
 * Agent-scoped `approval/request` answerer.
 *
 * @example
 * const approvals = createApprovalAnswerer({
 *   send: (peer, text) => sender.sendText(peer, text),
 *   isOwner: (peer, fromUserId) => accountService.isOwner(peer, fromUserId),
 * })
 * const bridge = new SessionBridge({ ctx, approval: approvals })
 */
export class ApprovalAnswerer {
  #sendFn
  #isOwner
  #timeoutMs
  #maxAsksPerTurn
  #maxConsecutiveTimeouts
  #maxReasonChars
  #now
  #setTimeoutImpl
  #clearTimeoutImpl
  #codeFactory
  #turnOf
  #cancelTurn
  #audit
  #auditFile
  #log

  /** @type {Map<string, object>} pending code → pending ask. */
  #pending = new Map()
  /** @type {Map<string, { peer: string, at: number }>} recently settled codes. */
  #usedCodes = new Map()
  /** @type {WeakMap<object, object>} per-agent turn counters. */
  #agents = new WeakMap()
  #auditChain = Promise.resolve()
  #closed = false

  /**
   * @param {object} options
   * @param {(peer: string, text: string) => Promise<object|void>} options.send
   * @param {(peer: string, fromUserId: string) => boolean|Promise<boolean>} [options.isOwner]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxAsksPerTurn]
   * @param {number} [options.maxConsecutiveTimeouts]
   * @param {number} [options.maxReasonChars]
   * @param {() => number} [options.now]
   * @param {Function} [options.setTimeout]
   * @param {Function} [options.clearTimeout]
   * @param {() => string|number} [options.codeFactory]
   * @param {(agent: object) => string|number|undefined} [options.turnOf]
   * @param {(agent: object, info: object) => void|Promise<void>} [options.cancelTurn]
   * @param {(entry: object) => void|Promise<void>} [options.audit]
   * @param {string|null} [options.auditFile] - null disables the file sink.
   * @param {string} [options.dshHome]
   * @param {(level: string, message: string) => void} [options.log]
   */
  constructor(options = {}) {
    if (typeof options.send !== 'function') {
      throw new TypeError('ApprovalAnswerer requires send(peer, text)')
    }
    this.#sendFn = options.send
    this.#isOwner =
      typeof options.isOwner === 'function' ? options.isOwner : () => false
    this.#timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_APPROVAL_TIMEOUT_MS)
    this.#maxAsksPerTurn = positiveInteger(
      options.maxAsksPerTurn,
      DEFAULT_MAX_ASKS_PER_TURN,
    )
    this.#maxConsecutiveTimeouts = positiveInteger(
      options.maxConsecutiveTimeouts,
      DEFAULT_MAX_CONSECUTIVE_TIMEOUTS,
    )
    this.#maxReasonChars = positiveInteger(options.maxReasonChars, DEFAULT_MAX_REASON_CHARS)
    this.#now = typeof options.now === 'function' ? options.now : Date.now
    this.#setTimeoutImpl = options.setTimeout ?? setTimeout
    this.#clearTimeoutImpl = options.clearTimeout ?? clearTimeout
    this.#codeFactory =
      typeof options.codeFactory === 'function' ? options.codeFactory : generateApprovalCode
    this.#turnOf = typeof options.turnOf === 'function' ? options.turnOf : () => undefined
    this.#cancelTurn =
      typeof options.cancelTurn === 'function' ? options.cancelTurn : defaultCancelTurn
    this.#audit = typeof options.audit === 'function' ? options.audit : null
    this.#auditFile =
      options.auditFile === null
        ? null
        : typeof options.auditFile === 'string' && options.auditFile !== ''
          ? options.auditFile
          : defaultAuditFile(options.dshHome)
    this.#log = typeof options.log === 'function' ? options.log : () => {}
  }

  get closed() {
    return this.#closed
  }

  /** Number of asks currently waiting for an owner reply. */
  pendingCount() {
    return this.#pending.size
  }

  /**
   * Register the answerer on one agent's scoped context.
   *
   * Must run inside `agents.create`/`resume` `setup(agentCtx, agent)`: Cordis
   * scopes the listener to the requesting agent, so web sessions are unaffected.
   *
   * @param {object} agentCtx - agent-scoped context with `on()`.
   * @param {object} agent - the agent whose approvals this answerer owns.
   * @param {{ peer: string, turnOf?: (agent: object) => string|number|undefined }} info
   * @returns {() => void} disposer.
   */
  attach(agentCtx, agent, info = {}) {
    if (!agentCtx || typeof agentCtx.on !== 'function') {
      throw new TypeError('ApprovalAnswerer.attach() requires an agent-scoped context with on()')
    }
    if (!agent || typeof agent !== 'object') {
      throw new TypeError('ApprovalAnswerer.attach() requires the agent')
    }
    const peer = typeof info.peer === 'string' ? info.peer : ''
    if (peer === '') {
      throw new TypeError('ApprovalAnswerer.attach() requires info.peer')
    }
    const turnOf = typeof info.turnOf === 'function' ? info.turnOf : this.#turnOf
    const listener = (req, next) => {
      // Defensive: the context is agent-scoped, but never claim another agent's
      // approval if dispatch ever hands one over.
      if (req?.agent && req.agent !== agent) {
        try {
          return typeof next === 'function' ? next() : Promise.resolve('unavailable')
        } catch {
          return Promise.resolve('unavailable')
        }
      }
      return this.#handle(req, { agent, peer, turnOf })
    }
    const dispose = agentCtx.on('approval/request', listener)
    return typeof dispose === 'function' ? dispose : () => {}
  }

  /**
   * Route one owner `/approve` or `/deny` reply to the matching ask.
   *
   * @param {object} input
   * @param {string} input.peer - canonical `accountId:peerUserId`.
   * @param {string} [input.fromUserId] - defaults to the peer's user part.
   * @param {'approve'|'deny'} input.decision
   * @param {string|number} input.code
   * @returns {Promise<{ ok: boolean, status: string, outcome?: string, callId?: string }>}
   */
  async answer(input = {}) {
    if (this.#closed) return { ok: false, status: 'closed' }
    if (!input || typeof input !== 'object') return { ok: false, status: 'invalid-code' }
    const peer = typeof input.peer === 'string' ? input.peer : ''
    const code = normalizeApprovalCode(input.code)
    const fromUserId =
      typeof input.fromUserId === 'string' && input.fromUserId !== ''
        ? input.fromUserId
        : ownerFromPeer(peer)
    const decision =
      input.decision === 'approve' || input.decision === 'allow'
        ? 'approve'
        : input.decision === 'deny' || input.decision === 'reject'
          ? 'deny'
          : null
    if (peer === '') return { ok: false, status: 'invalid-peer' }
    if (code === '') return { ok: false, status: 'invalid-code' }

    let owner = false
    try {
      owner = (await this.#isOwner(peer, fromUserId)) === true
    } catch (err) {
      this.#log('warn', `weixin approval owner check failed: ${err?.message ?? 'error'}`)
      owner = false
    }

    const pending = this.#pending.get(code)
    if (pending && pending.peer === peer) {
      if (!owner) {
        this.#settle(pending, 'rejected', 'non-owner')
        this.#recordAudit({
          type: 'approval-answer',
          peer,
          fromUserId,
          result: 'not-owner',
          callId: pending.callId,
        })
        return { ok: false, status: 'not-owner', outcome: 'rejected' }
      }
      if (decision === null) {
        this.#settle(pending, 'rejected', 'invalid-decision')
        this.#recordAudit({
          type: 'approval-answer',
          peer,
          fromUserId,
          result: 'invalid-decision',
          callId: pending.callId,
        })
        return { ok: false, status: 'invalid-decision', outcome: 'rejected' }
      }
      const outcome = decision === 'approve' ? 'allowed-once' : 'rejected'
      this.#settle(pending, outcome, decision === 'approve' ? 'approved' : 'denied')
      return {
        ok: true,
        status: decision === 'approve' ? 'approved' : 'denied',
        outcome,
        callId: pending.callId,
      }
    }

    if (!owner) {
      this.#recordAudit({
        type: 'approval-answer',
        peer,
        fromUserId,
        result: 'not-owner',
      })
      return { ok: false, status: 'not-owner' }
    }

    if (this.#usedCodes.has(code)) {
      this.#recordAudit({ type: 'approval-answer', peer, fromUserId, result: 'replayed' })
      return { ok: false, status: 'replayed' }
    }

    // An owner typo must not leave the action waiting: the ask fails closed.
    const fallback = this.#pendingForPeer(peer)
    if (fallback) {
      this.#settle(fallback, 'rejected', 'wrong-code')
      this.#recordAudit({
        type: 'approval-answer',
        peer,
        fromUserId,
        result: 'wrong-code',
        callId: fallback.callId,
      })
      return { ok: false, status: 'wrong-code', outcome: 'rejected' }
    }

    this.#recordAudit({ type: 'approval-answer', peer, fromUserId, result: 'invalid-code' })
    return { ok: false, status: 'invalid-code' }
  }

  /** Resolve pending asks as rejected and flush the audit chain. */
  async close() {
    if (this.#closed) return
    this.#closed = true
    for (const pending of [...this.#pending.values()]) {
      this.#settle(pending, 'rejected', 'closed')
    }
    await this.#auditChain
  }

  async #handle(req, { agent, peer, turnOf }) {
    try {
      return await this.#ask(req, { agent, peer, turnOf })
    } catch (err) {
      this.#log('warn', `weixin approval ask failed: ${err?.message ?? 'error'}`)
      this.#recordAudit({
        type: 'approval-error',
        peer,
        reason: cleanLabel(err?.message, 160),
      })
      return 'rejected'
    }
  }

  async #ask(req, { agent, peer, turnOf }) {
    if (this.#closed) return 'rejected'
    if (req?.signal?.aborted) return 'cancelled'

    const owner = req?.agent ?? agent
    const turnKey = this.#turnKey(turnOf, owner)
    const state = this.#stateFor(owner, turnKey)
    if (state.cancelled) return 'cancelled'

    const toolName = cleanLabel(req?.toolName, 80) || 'unknown-tool'
    const callId = typeof req?.callId === 'string' ? req.callId : ''
    const sessionId =
      typeof owner?.session?.id === 'string' && owner.session.id !== ''
        ? owner.session.id
        : ''
    if (state.asks >= this.#maxAsksPerTurn) {
      this.#recordAudit({
        type: 'approval-limit',
        peer,
        sessionId,
        callId,
        toolName,
        reason: 'max-asks-per-turn',
      })
      this.#log('warn', `weixin approval limit reached for ${peer}`)
      return 'rejected'
    }
    state.asks += 1

    const reason =
      typeof req?.reason === 'string' && req.reason !== ''
        ? req.reason
        : typeof req?.displayReason?.zh === 'string'
          ? req.displayReason.zh
          : ''
    const summary = redactApprovalText(reason, this.#maxReasonChars)
    const code = this.#nextCode()

    let resolve
    const promise = new Promise((done) => {
      resolve = done
    })
    const pending = {
      code,
      peer,
      sessionId,
      callId,
      toolName,
      agent: owner,
      state,
      signal: req?.signal,
      timer: null,
      onAbort: null,
      settled: false,
      resolve,
    }
    this.#pending.set(code, pending)
    this.#recordAudit({
      type: 'approval-asked',
      peer,
      sessionId,
      callId,
      toolName,
      reason: summary,
    })

    pending.timer = this.#setTimeoutImpl(() => this.#onTimeout(pending), this.#timeoutMs)
    if (pending.signal) {
      pending.onAbort = () => this.#settle(pending, 'cancelled', 'aborted')
      pending.signal.addEventListener('abort', pending.onAbort, { once: true })
    }

    try {
      await this.#deliver(peer, formatApprovalMessage({
        toolName,
        summary,
        code,
        timeoutMs: this.#timeoutMs,
      }))
    } catch (err) {
      this.#log('warn', `weixin approval message failed: ${err?.message ?? 'error'}`)
      this.#settle(pending, 'rejected', 'send-failed')
    }
    return promise
  }

  #onTimeout(pending) {
    if (pending.settled) return
    pending.timer = null
    const state = pending.state
    state.consecutiveTimeouts += 1
    const trip =
      state.consecutiveTimeouts >= this.#maxConsecutiveTimeouts && state.cancelled !== true
    if (trip) state.cancelled = true
    this.#settle(pending, 'rejected', 'timeout')
    if (trip) void this.#cancelForTimeout(pending)
  }

  async #cancelForTimeout(pending) {
    this.#recordAudit({
      type: 'approval-turn-cancelled',
      peer: pending.peer,
      sessionId: pending.sessionId,
      callId: pending.callId,
      toolName: pending.toolName,
      reason: 'approval-timeout',
    })
    try {
      await this.#cancelTurn(pending.agent, {
        reason: 'approval-timeout',
        peer: pending.peer,
        sessionId: pending.sessionId,
      })
    } catch (err) {
      this.#log('warn', `weixin approval turn cancel failed: ${err?.message ?? 'error'}`)
    }
    try {
      await this.#deliver(pending.peer, TIMEOUT_CANCEL_TEXT)
    } catch (err) {
      this.#log('warn', `weixin approval timeout notice failed: ${err?.message ?? 'error'}`)
    }
  }

  #settle(pending, outcome, cause) {
    if (pending.settled) return false
    pending.settled = true
    this.#pending.delete(pending.code)
    if (pending.timer !== null) {
      this.#clearTimeoutImpl(pending.timer)
      pending.timer = null
    }
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener('abort', pending.onAbort)
      pending.onAbort = null
    }
    this.#usedCodes.set(pending.code, { peer: pending.peer, at: this.#now() })
    this.#pruneUsedCodes()
    if (cause === 'approved' || cause === 'denied') {
      pending.state.consecutiveTimeouts = 0
    }
    this.#recordAudit({
      type: 'approval-decided',
      peer: pending.peer,
      sessionId: pending.sessionId,
      callId: pending.callId,
      toolName: pending.toolName,
      outcome,
      cause,
    })
    pending.resolve(outcome)
    return true
  }

  #pendingForPeer(peer) {
    for (const pending of this.#pending.values()) {
      if (pending.peer === peer) return pending
    }
    return null
  }

  #nextCode() {
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
      const code = normalizeApprovalCode(this.#codeFactory())
      if (code !== '' && !this.#pending.has(code) && !this.#usedCodes.has(code)) return code
    }
    throw new Error('could not allocate a unique approval code')
  }

  #pruneUsedCodes() {
    if (this.#usedCodes.size <= USED_CODE_LIMIT) return
    for (const code of this.#usedCodes.keys()) {
      if (this.#usedCodes.size <= USED_CODE_LIMIT / 2) break
      this.#usedCodes.delete(code)
    }
  }

  #turnKey(turnOf, agent) {
    try {
      const value = turnOf?.(agent)
      return value === undefined || value === null ? 'unknown' : String(value)
    } catch {
      return 'unknown'
    }
  }

  #stateFor(agent, turnKey) {
    const existing = this.#agents.get(agent)
    if (existing && existing.turnKey === turnKey) return existing
    const state = { turnKey, asks: 0, consecutiveTimeouts: 0, cancelled: false }
    this.#agents.set(agent, state)
    return state
  }

  async #deliver(peer, text) {
    const result = await this.#sendFn(peer, text)
    if (result && result.ok === false) {
      throw new Error(`send failed: ${result.reason ?? result.error?.code ?? 'unknown'}`)
    }
    return result
  }

  #recordAudit(entry) {
    const item = { at: this.#now(), ...entry }
    if (this.#audit) {
      try {
        const result = this.#audit(item)
        if (result && typeof result.catch === 'function') {
          result.catch((err) => {
            this.#log('warn', `weixin approval audit failed: ${err?.message ?? 'error'}`)
          })
        }
      } catch (err) {
        this.#log('warn', `weixin approval audit failed: ${err?.message ?? 'error'}`)
      }
      return
    }
    if (this.#auditFile === null) return
    this.#auditChain = this.#auditChain
      .then(async () => {
        await mkdir(dirname(this.#auditFile), { recursive: true, mode: 0o700 })
        await appendFile(this.#auditFile, `${JSON.stringify(item)}\n`, { mode: 0o600 })
      })
      .catch((err) => {
        this.#log('warn', `weixin approval audit write failed: ${err?.message ?? 'error'}`)
      })
  }
}

/** Convenience factory mirroring the other dsh-weixin modules. */
export function createApprovalAnswerer(options) {
  return new ApprovalAnswerer(options)
}
