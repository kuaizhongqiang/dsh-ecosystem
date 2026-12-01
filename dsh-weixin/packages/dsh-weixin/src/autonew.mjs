/**
 * Automatic session rotation for Weixin (issue #73, docs/009-commands.md).
 *
 * 001-design §4.3 defines three triggers, checked in this order:
 *   1. idle  > `autoNewIdleDays`   (default 7 days)
 *   2. turns > `autoNewTurns`      (default 200)
 *   3. three consecutive model-context overflows in the same session
 *
 * A context usage of 80% or more is *not* a rotation trigger: it only asks the
 * owner to run `/new` (001-design §4.3 keeps compaction + hint for that case).
 *
 * The manager only moves the mapping (`sessions.rotate`) and sends one notice
 * through the injected sender. It never disposes an agent: the bridge's idle
 * sweep reaps the retired one (issue #73 boundary).
 */

import { NEW_SESSION_SUGGESTION, formatNewSessionNotice } from './commands.mjs'

export const DEFAULT_AUTO_NEW_IDLE_DAYS = 7
export const DEFAULT_AUTO_NEW_TURNS = 200
export const DEFAULT_CONTEXT_OVERFLOW_LIMIT = 3
export const DEFAULT_CONTEXT_USAGE_SUGGEST = 0.8
export const DAY_MS = 24 * 60 * 60 * 1000

export const ROTATION_REASONS = Object.freeze(['idle', 'turns', 'context-overflow'])

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function ratio(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1
    ? value
    : fallback
}

/**
 * Fill defaults and reject values that would disable safety on their own
 * (0/negative instead of "unlimited").
 *
 * @param {object} [config]
 * @returns {{ idleDays: number, maxTurns: number, contextOverflowLimit: number, contextUsageThreshold: number }}
 */
export function normalizeAutoNewConfig(config = {}) {
  return {
    idleDays: positiveNumber(config.idleDays, DEFAULT_AUTO_NEW_IDLE_DAYS),
    maxTurns: positiveInteger(config.maxTurns, DEFAULT_AUTO_NEW_TURNS),
    contextOverflowLimit: positiveInteger(
      config.contextOverflowLimit,
      DEFAULT_CONTEXT_OVERFLOW_LIMIT,
    ),
    contextUsageThreshold: ratio(config.contextUsageThreshold, DEFAULT_CONTEXT_USAGE_SUGGEST),
  }
}

/**
 * Decide whether one peer's session should rotate now.
 *
 * @param {object} facts
 * @param {number} [facts.lastActiveAt] - epoch ms from the peer mapping.
 * @param {number} [facts.turns] - committed turns in this session.
 * @param {number} [facts.contextOverflows] - consecutive overflow count.
 * @param {object} [options] - config fields plus `now` (epoch ms).
 * @returns {'idle' | 'turns' | 'context-overflow' | null}
 */
export function rotationReason(facts = {}, options = {}) {
  const config = normalizeAutoNewConfig(options)
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const lastActiveAt = Number.isFinite(facts.lastActiveAt) ? facts.lastActiveAt : 0
  if (lastActiveAt > 0 && now - lastActiveAt > config.idleDays * DAY_MS) return 'idle'
  if (Number.isFinite(facts.turns) && facts.turns > config.maxTurns) return 'turns'
  if (
    Number.isFinite(facts.contextOverflows) &&
    facts.contextOverflows >= config.contextOverflowLimit
  ) {
    return 'context-overflow'
  }
  return null
}

/**
 * Best-effort detector the host can use for `afterTurn({ contextOverflows })`.
 * It is intentionally a classifier, not a dependency on a harness error type.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isContextOverflowError(error) {
  const text = [error?.code, error?.name, error?.message]
    .filter((part) => typeof part === 'string' && part !== '')
    .join(' ')
  return /context[ _-]?(length|window|overflow)|maximum context|too many tokens|token (limit|budget)/i.test(
    text,
  )
}

function contextUsageRatio(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return null
  return number > 1 ? number / 100 : number
}

/**
 * Drives the three rotation triggers and the 80% suggestion.
 *
 * `sessions` is the bridge-like seam: `state(peer)` and `rotate(peer, { reason })`.
 * `sender` is the outbound seam (`sendText(peer, text)`), used for the one-line
 * rotation notice. Neither is constructed here, so tests and the plugin index
 * can supply fakes or the real sender.
 */
export class AutoNewManager {
  #sessions
  #sender
  #config
  #now
  #audit
  #log
  #overflow = new Map()
  #chains = new Map()

  /**
   * @param {object} options
   * @param {{ state: (peer: string) => Promise<object | null>,
   *   rotate: (peer: string, options: { reason: string }) => Promise<object | null> }} options.sessions
   * @param {{ sendText?: (peer: string, text: string) => Promise<unknown> }} [options.sender]
   * @param {object} [options.config]
   * @param {() => number} [options.now]
   * @param {(entry: object) => void} [options.audit]
   * @param {(level: string, message: string) => void} [options.log]
   */
  constructor(options = {}) {
    if (!options.sessions || typeof options.sessions.state !== 'function') {
      throw new TypeError('AutoNewManager requires sessions.state(peer)')
    }
    if (typeof options.sessions.rotate !== 'function') {
      throw new TypeError('AutoNewManager requires sessions.rotate(peer, options)')
    }
    this.#sessions = options.sessions
    this.#sender = options.sender ?? null
    this.#config = normalizeAutoNewConfig(options.config)
    this.#now = typeof options.now === 'function' ? options.now : Date.now
    this.#audit = typeof options.audit === 'function' ? options.audit : null
    this.#log = typeof options.log === 'function' ? options.log : () => {}
  }

  get config() {
    return { ...this.#config }
  }

  /** Drop the in-memory overflow streak (peer removed, mapping reset by hand). */
  reset(peer) {
    this.#overflow.delete(peer)
  }

  /** Per peer, serialize rotation checks so two triggers cannot rotate twice. */
  #serial(peer, operation) {
    const previous = this.#chains.get(peer) ?? Promise.resolve()
    const result = previous.then(operation)
    const settled = result.then(
      () => undefined,
      () => undefined,
    )
    this.#chains.set(peer, settled)
    return result.finally(() => {
      if (this.#chains.get(peer) === settled) this.#chains.delete(peer)
    })
  }

  #streakFor(peer, sessionId) {
    const record = this.#overflow.get(peer)
    if (!record || record.sessionId !== sessionId) return 0
    return record.count
  }

  #setStreak(peer, sessionId, count) {
    if (count > 0) this.#overflow.set(peer, { sessionId, count })
    else this.#overflow.delete(peer)
  }

  /**
   * Check before delivering an inbound message (idle/turn triggers).
   * Rotation happens before the message opens the new session.
   *
   * @param {string} peer
   * @returns {Promise<object>} `{ rotated, reason, state, notice?, sent? }`
   */
  async checkBeforeDeliver(peer) {
    return this.#serial(peer, async () => {
      const state = await this.#sessions.state(peer)
      if (!state) return { rotated: false, reason: null, state: null }
      const reason = rotationReason(
        {
          lastActiveAt: state.lastActiveAt,
          turns: state.turns,
          contextOverflows: this.#streakFor(peer, state.sessionId),
        },
        { ...this.#config, now: this.#now() },
      )
      if (!reason) return { rotated: false, reason: null, state }
      return this.#rotate(peer, reason)
    })
  }

  /**
   * Check after a turn settles.
   *
   * @param {string} peer
   * @param {object} [facts]
   * @param {boolean} [facts.contextOverflows] - this turn hit a context overflow.
   * @param {number} [facts.contextUsage] - ratio (0..1) or percent.
   * @returns {Promise<object>} rotation result, or `{ rotated: false, suggestNew, text }`.
   */
  async afterTurn(peer, facts = {}) {
    return this.#serial(peer, async () => {
      const state = await this.#sessions.state(peer)
      if (!state) {
        this.reset(peer)
        return { rotated: false, reason: null, state: null }
      }
      const previous = this.#streakFor(peer, state.sessionId)
      const streak = facts.contextOverflows === true ? previous + 1 : 0
      this.#setStreak(peer, state.sessionId, streak)

      const reason = rotationReason(
        {
          lastActiveAt: state.lastActiveAt,
          turns: state.turns,
          contextOverflows: streak,
        },
        { ...this.#config, now: this.#now() },
      )
      if (reason) return this.#rotate(peer, reason)

      const usage = contextUsageRatio(facts.contextUsage)
      if (usage !== null && usage >= this.#config.contextUsageThreshold) {
        return {
          rotated: false,
          reason: null,
          state,
          suggestNew: true,
          text: NEW_SESSION_SUGGESTION,
        }
      }
      return { rotated: false, reason: null, state }
    })
  }

  async #rotate(peer, reason) {
    const result = await this.#sessions.rotate(peer, { reason })
    if (!result || typeof result.oldSessionId !== 'string' || result.oldSessionId === '') {
      return { rotated: false, reason: null, state: null }
    }
    this.reset(peer)
    const notice = formatNewSessionNotice(result)
    let sent = false
    if (this.#sender && typeof this.#sender.sendText === 'function') {
      try {
        await this.#sender.sendText(peer, notice)
        sent = true
      } catch (err) {
        this.#log('warn', `weixin auto-new notice failed: ${err?.message ?? 'error'}`)
      }
    }
    if (this.#audit) {
      try {
        this.#audit({
          type: 'auto-new',
          peer,
          reason,
          oldSessionId: result.oldSessionId,
          newSessionId: result.newSessionId ?? null,
        })
      } catch (err) {
        this.#log('warn', `weixin auto-new audit failed: ${err?.message ?? 'error'}`)
      }
    }
    return {
      rotated: true,
      reason,
      oldSessionId: result.oldSessionId,
      newSessionId: result.newSessionId ?? null,
      notice,
      sent,
    }
  }
}
