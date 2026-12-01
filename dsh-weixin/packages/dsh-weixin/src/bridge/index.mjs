/**
 * peer ⇄ dsh session bridge for Weixin (issue #70).
 *
 * Responsibilities:
 * - one persistent dsh Session per `accountId:peerUserId`;
 * - create on first message, lazy resume after a restart, idle dispose after
 *   30 minutes without traffic (the Session log stays);
 * - deliver inbound text through `handle.agent.followup()`;
 * - translate `agent/assistant-stream` and `session/event` tool events into
 *   outbound-facing events carrying a per-turn `runId` (see docs/006-bridge.md);
 * - `/stop` through `handle.agent.cancel({ kind: 'user' })`.
 *
 * The bridge does not send Weixin messages, split text, or parse slash
 * commands; those layers subscribe to its events or call its methods. An
 * optional approval answerer is attached inside `setup`, so its answerer is
 * agent-scoped to the Weixin-origin agent (issue #76, docs/003-security §3.1).
 */

import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PeerStateStore, defaultStateFile, resolveDshHome } from './state.mjs'
import { createTextMessage } from './message.mjs'
import { DEFAULT_PRESET_ID, createPresetSetup, recordedPreset } from '../preset.mjs'

export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000
export const DEFAULT_REAP_INTERVAL_MS = 60 * 1000
export const MAX_VISIBLE_TOOL_PROGRESS = 3

/** Stable session id for one peer generation: `wx-<sha256(key#generation)[0..32]>`. */
export function sessionIdFor(key, generation = 0) {
  if (typeof key !== 'string' || key === '') throw new TypeError('sessionIdFor requires a peer key')
  const value = Number.isSafeInteger(generation) && generation >= 0 ? generation : 0
  return `wx-${createHash('sha256').update(`${key}#${value}`).digest('hex').slice(0, 32)}`
}

/** Compose the canonical mapping key. */
export function peerKey(accountId, peerUserId) {
  if (typeof accountId !== 'string' || accountId === '') {
    throw new TypeError('peerKey requires a non-empty accountId')
  }
  if (typeof peerUserId !== 'string' || peerUserId === '') {
    throw new TypeError('peerKey requires a non-empty peerUserId')
  }
  return `${accountId}:${peerUserId}`
}

/**
 * Accept either `accountId:peerUserId` or `{ accountId, peerUserId }`.
 * @param {string | { accountId?: string, peerUserId?: string }} peer
 * @returns {string}
 */
export function normalizePeer(peer) {
  if (typeof peer === 'string') {
    if (peer === '') throw new TypeError('peer key must not be empty')
    return peer
  }
  if (peer && typeof peer === 'object') {
    if (typeof peer.key === 'string' && peer.key !== '') return peer.key
    return peerKey(peer.accountId, peer.peerUserId)
  }
  throw new TypeError('peer must be a key string or { accountId, peerUserId }')
}

/** Map a `tool/result` event to the type-12 status vocabulary. */
export function toolResultStatus(data) {
  const isError = data?.message?.isError
  if (typeof isError !== 'boolean') return 'unknown'
  if (!isError) return 'completed'
  const code = data?.error?.code
  if (typeof code === 'string' && /(block|deny|denied|reject)/i.test(code)) return 'blocked'
  return 'failed'
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

export class SessionBridge {
  #ctx
  #store
  #approval
  #configuredPresetId
  #cwd
  #agentOptions
  #idleTimeoutMs
  #reapIntervalMs
  #now
  #setIntervalImpl
  #clearIntervalImpl
  #log
  #sessionIdFactory
  #runIdFactory
  #events
  #live = new Map()
  #bySession = new Map()
  #turns = new Map()
  #attempts = new Map()
  /** Agents detached by /new or auto-new; idle-reaped, never disposed inline. */
  #retired = new Map()
  #chains = new Map()
  #writes = new Set()
  #disposers = []
  #timer = null
  #started = false
  #closed = false

  /**
   * @param {object} options
   * @param {object} options.ctx - dsh plugin context (agents/agentPresets/on).
   * @param {string | null} [options.stateFile] - mapping path; null = memory only.
   * @param {string} [options.dshHome] - used for the default state file and cwd.
   * @param {string} [options.cwd] - session working directory.
   * @param {string} [options.presetId] - preset for fresh sessions.
   * @param {{ provider: string, model: string }} [options.agentOptions]
   * @param {number} [options.idleTimeoutMs] - idle window before dispose.
   * @param {number} [options.reapIntervalMs] - sweep interval.
   * @param {() => number} [options.now]
   * @param {Function} [options.setInterval]
   * @param {Function} [options.clearInterval]
   * @param {(level: string, message: string) => void} [options.log]
   * @param {(key: string, generation: number) => string} [options.sessionIdFactory]
   * @param {() => string} [options.runIdFactory]
   * @param {{ attach: Function }} [options.approval] - owner approval answerer;
   *   attached inside `setup` so its `approval/request` listener stays
   *   agent-scoped and never answers web-session approvals.
   */
  constructor(options = {}) {
    if (!options.ctx || typeof options.ctx !== 'object') {
      throw new TypeError('SessionBridge requires options.ctx')
    }
    this.#ctx = options.ctx
    if (
      options.approval !== undefined &&
      options.approval !== null &&
      (typeof options.approval !== 'object' || typeof options.approval.attach !== 'function')
    ) {
      throw new TypeError('options.approval requires attach(agentCtx, agent, info)')
    }
    this.#approval = options.approval ?? null
    this.#configuredPresetId =
      typeof options.presetId === 'string' && options.presetId !== ''
        ? options.presetId
        : DEFAULT_PRESET_ID
    this.#cwd = resolve(
      typeof options.cwd === 'string' && options.cwd !== ''
        ? options.cwd
        : join(resolveDshHome(options.dshHome), 'weixin', 'workspace'),
    )
    this.#agentOptions = normalizeAgentOptions(options.agentOptions)
    this.#idleTimeoutMs = Number.isFinite(options.idleTimeoutMs)
      ? Math.max(0, Math.floor(options.idleTimeoutMs))
      : DEFAULT_IDLE_TIMEOUT_MS
    this.#reapIntervalMs = positiveInteger(options.reapIntervalMs, DEFAULT_REAP_INTERVAL_MS)
    this.#now = typeof options.now === 'function' ? options.now : Date.now
    this.#setIntervalImpl = options.setInterval ?? setInterval
    this.#clearIntervalImpl = options.clearInterval ?? clearInterval
    this.#log = typeof options.log === 'function' ? options.log : () => {}
    this.#sessionIdFactory =
      typeof options.sessionIdFactory === 'function'
        ? options.sessionIdFactory
        : (key, generation) => sessionIdFor(key, generation)
    this.#runIdFactory =
      typeof options.runIdFactory === 'function'
        ? options.runIdFactory
        : () => `run-${randomUUID()}`
    this.#events = new EventEmitter()
    this.#events.setMaxListeners(50)
    this.#store = new PeerStateStore({
      file:
        options.stateFile === null
          ? null
          : typeof options.stateFile === 'string' && options.stateFile !== ''
            ? options.stateFile
            : defaultStateFile(options.dshHome),
      log: this.#log,
    })
  }

  /** Register context listeners and the idle sweep. Idempotent. */
  start() {
    if (this.#closed) throw new Error('session bridge is closed')
    if (this.#started) return this
    this.#started = true
    const ctx = this.#ctx
    if (typeof ctx.on === 'function') {
      this.#disposers.push(
        ctx.on('agent/status', (payload) => this.#onAgentStatus(payload)),
        ctx.on('agent/assistant-stream', (payload) => this.#onAssistantStream(payload)),
        ctx.on('session/event', (session, event) => this.#onSessionEvent(session, event)),
        ctx.on('agent/disposed', (payload) => this.#onAgentDisposed(payload)),
      )
    }
    if (this.#idleTimeoutMs > 0 && this.#reapIntervalMs > 0) {
      this.#timer = this.#setIntervalImpl(() => {
        this.sweepIdle().catch((err) => {
          this.#log('warn', `weixin idle sweep failed: ${err?.message ?? 'error'}`)
        })
      }, this.#reapIntervalMs)
      this.#timer?.unref?.()
    }
    return this
  }

  /** Subscribe to a bridge event; returns an unsubscribe function. */
  on(name, handler) {
    if (typeof handler !== 'function') throw new TypeError('on() requires a handler')
    this.#events.on(name, handler)
    return () => this.#events.off(name, handler)
  }

  once(name, handler) {
    if (typeof handler !== 'function') throw new TypeError('once() requires a handler')
    this.#events.once(name, handler)
    return () => this.#events.off(name, handler)
  }

  off(name, handler) {
    this.#events.off(name, handler)
    return this
  }

  /** The live agent tracked for one peer, if any. */
  live(peer) {
    const key = normalizePeer(peer)
    const live = this.#live.get(key)
    if (!live) return undefined
    return this.#agentAlive(live) ? live.agent : undefined
  }

  /** Last known mapping for one peer. */
  async state(peer) {
    return this.#store.get(normalizePeer(peer))
  }

  /**
   * Deliver one inbound text message to the peer's session.
   *
   * @param {string | { accountId: string, peerUserId: string }} peer
   * @param {object} input
   * @param {string} input.text
   * @param {string} [input.messageId] - stable inbox id (inbound message id).
   * @param {readonly object[]} [input.content] - explicit model-facing blocks.
   * @param {object} [input.source]
   * @returns {Promise<{ sessionId: string, messageId: string }>}
   */
  async deliver(peer, input) {
    this.start()
    const key = normalizePeer(peer)
    if (!input || typeof input !== 'object') throw new TypeError('deliver() requires an input object')
    const text = typeof input.text === 'string' ? input.text : ''
    const hasContent = Array.isArray(input.content) && input.content.length > 0
    if (text === '' && !hasContent) throw new TypeError('deliver() requires non-empty text or content')

    return this.#serial(key, async () => {
      const live = await this.#openAgent(key)
      const message = createTextMessage(text, {
        ...(typeof input.messageId === 'string' && input.messageId !== ''
          ? { messageId: input.messageId }
          : {}),
        ...(hasContent ? { content: input.content } : {}),
        ...(input.source ? { source: input.source } : {}),
      })
      live.agent.followup(message)
      live.lastActiveAt = this.#now()
      live.state.lastActiveAt = live.lastActiveAt
      this.#persist(live)
      this.#emit('message-delivered', {
        peer: key,
        sessionId: live.agent.session.id,
        messageId: message.id,
      })
      return { sessionId: live.agent.session.id, messageId: message.id }
    })
  }

  /**
   * Deliver a normalized inbound message (docs/005-inbound.md).
   * @param {object} message
   * @returns {Promise<{ sessionId: string, messageId: string }>}
   */
  async deliverInbound(message) {
    if (!message || typeof message !== 'object') {
      throw new TypeError('deliverInbound() requires an inbound message')
    }
    const key = peerKey(message.accountId, message.fromUserId)
    return this.deliver(key, {
      text: formatInboundBody(message),
      ...(typeof message.id === 'string' && message.id !== '' ? { messageId: message.id } : {}),
    })
  }

  /**
   * `/stop`: cancel the peer's active turn with a user cause.
   * @returns {Promise<boolean>} whether a live agent was present.
   */
  async stop(peer) {
    this.start()
    const key = normalizePeer(peer)
    return this.#serial(key, async () => {
      const live = this.#live.get(key)
      if (!live || !this.#agentAlive(live)) return false
      live.agent.cancel({ kind: 'user' })
      try {
        await live.agent.whenIdle()
      } catch (err) {
        this.#log('warn', `weixin stop wait failed: ${err?.message ?? 'error'}`)
      }
      live.lastActiveAt = this.#now()
      live.state.lastActiveAt = live.lastActiveAt
      this.#persist(live)
      return true
    })
  }

  /**
   * Move one peer's mapping to the next session generation (`/new`, auto-new).
   *
   * The old Session log stays in the dsh session store; the old live agent is
   * detached into the retired set and reaped by `sweepIdle()` once idle — this
   * method never disposes an agent (issue #73 boundary). The next `deliver()`
   * creates/resumes the new generation.
   *
   * @param {string | { accountId: string, peerUserId: string }} peer
   * @param {{ reason?: string }} [options]
   * @returns {Promise<{ peer: string, oldSessionId: string, newSessionId: string,
   *   generation: number, reason: string } | null>} null when no mapping exists.
   */
  async rotate(peer, options = {}) {
    this.start()
    const key = normalizePeer(peer)
    const reason =
      typeof options.reason === 'string' && options.reason !== '' ? options.reason : 'manual'
    return this.#serial(key, async () => {
      const state = await this.#store.get(key)
      if (!state) return null
      const generation = (state.generation ?? 0) + 1
      const oldSessionId = state.sessionId
      const sessionId = this.#sessionIdFactory(key, generation)
      if (sessionId === oldSessionId) {
        throw new Error('session id factory did not advance the generation')
      }
      const now = this.#now()
      const next = {
        ...state,
        sessionId,
        generation,
        turns: 0,
        createdAt: now,
        lastActiveAt: now,
        title: null,
        pending: true,
      }
      // The new generation has no session yet, so a stale "session preset" must
      // not leak into `/preset` info.
      delete next.sessionPreset
      await this.#store.set(key, next)
      const live = this.#live.get(key)
      if (live) this.#retire(key, live)
      this.#emit('session-rotated', {
        peer: key,
        oldSessionId,
        newSessionId: sessionId,
        reason,
      })
      return { peer: key, oldSessionId, newSessionId: sessionId, generation, reason }
    })
  }

  /**
   * Persist a model choice for the peer and apply it to the next step of a live
   * agent through `agent.model.select()` (dsh 0.2.x session model selection).
   *
   * @param {string | { accountId: string, peerUserId: string }} peer
   * @param {string} model
   * @returns {Promise<object>} the updated mapping plus `applied`.
   */
  async setModel(peer, model) {
    this.start()
    const key = normalizePeer(peer)
    const value = typeof model === 'string' ? model.trim() : ''
    if (value === '') throw new TypeError('setModel() requires a non-empty model id')
    return this.#serial(key, async () => {
      const state = await this.#store.get(key)
      if (!state) throw new Error('cannot switch model before the peer has a session')
      const next = { ...state, model: value, lastActiveAt: this.#now() }
      await this.#store.set(key, next)
      const live = this.#live.get(key)
      let applied = false
      if (live && this.#agentAlive(live)) {
        applied = await this.#selectModel(live.agent, value)
        live.state.model = value
        live.state.lastActiveAt = next.lastActiveAt
      }
      this.#emit('session-model-changed', {
        peer: key,
        sessionId: next.sessionId,
        model: value,
        applied,
      })
      return { ...next, applied }
    })
  }

  /**
   * Record the preset for the next fresh session. The current session keeps the
   * preset recorded in its own log (001 §4.2); `/new` is how it takes effect.
   *
   * @param {string | { accountId: string, peerUserId: string }} peer
   * @param {string} presetId
   * @returns {Promise<object>} the updated mapping.
   */
  async setPreset(peer, presetId) {
    this.start()
    const key = normalizePeer(peer)
    // An empty value clears the peer override, so the next session falls back to
    // the configured default (`/preset reset`).
    const value = typeof presetId === 'string' ? presetId.trim() : ''
    return this.#serial(key, async () => {
      const state = await this.#store.get(key)
      if (!state) throw new Error('cannot switch preset before the peer has a session')
      const next = { ...state }
      // `presetId` is the peer's choice for the *next* session. It is never
      // overwritten from a session's recorded preset, so the choice survives a
      // restart or an idle re-open (issue #93); the running session keeps the
      // preset recorded in its own log (exposed as `sessionPreset`).
      if (value === '') delete next.presetId
      else next.presetId = value
      await this.#store.set(key, next)
      this.#emit('session-preset-changed', {
        peer: key,
        sessionId: next.sessionId,
        presetId: value === '' ? null : value,
      })
      return { ...next }
    })
  }

  /**
   * Dispose agents idle for longer than `idleTimeoutMs`. Sessions stay stored.
   * @param {number} [now]
   * @returns {Promise<string[]>} reaped peer keys.
   */
  async sweepIdle(now = this.#now()) {
    this.start()
    const at = Number.isFinite(now) ? now : this.#now()
    const keys = [...this.#live.keys()]
    const reaped = []
    await Promise.all(
      keys.map((key) =>
        this.#serial(key, async () => {
          const live = this.#live.get(key)
          if (!live || !this.#agentAlive(live)) {
            this.#untrack(key)
            return
          }
          if (live.agent.status === 'running') {
            live.lastActiveAt = at
            return
          }
          const last = Math.max(live.lastActiveAt ?? 0, live.state?.lastActiveAt ?? 0)
          if (at - last < this.#idleTimeoutMs) return
          this.#untrack(key)
          try {
            if (live.handle) await live.handle.dispose()
          } catch (err) {
            this.#log('warn', `weixin idle dispose failed: ${err?.name ?? 'error'}`)
          }
          reaped.push(key)
          this.#emit('agent-reaped', { peer: key, sessionId: live.agent.session.id })
        }),
      ),
    )
    // Agents detached by /new or auto-new: no longer route messages, but the
    // bridge still owns their handle and reaps them once they are idle.
    for (const [sessionId, entry] of [...this.#retired]) {
      if (entry.agent?.status === 'running') {
        entry.lastActiveAt = at
        continue
      }
      if (at - entry.lastActiveAt < this.#idleTimeoutMs) continue
      this.#retired.delete(sessionId)
      try {
        await entry.handle.dispose()
      } catch (err) {
        this.#log('warn', `weixin retired dispose failed: ${err?.name ?? 'error'}`)
      }
      reaped.push(entry.key)
      this.#emit('agent-reaped', { peer: entry.key, sessionId })
    }
    return reaped
  }

  /**
   * Stop listeners and timers; optionally dispose every agent this bridge owns.
   * @param {{ disposeAgents?: boolean }} [options]
   */
  async close(options = {}) {
    if (this.#closed) return
    this.#closed = true
    if (this.#timer) {
      this.#clearIntervalImpl(this.#timer)
      this.#timer = null
    }
    for (const dispose of this.#disposers.splice(0)) {
      try {
        dispose()
      } catch (err) {
        this.#log('warn', `weixin bridge listener dispose failed: ${err?.message ?? 'error'}`)
      }
    }
    const lives = [...this.#live.values()]
    const retired = [...this.#retired.values()]
    this.#live.clear()
    this.#retired.clear()
    this.#bySession.clear()
    this.#turns.clear()
    this.#attempts.clear()
    if (options.disposeAgents !== false) {
      await Promise.allSettled([
        ...lives.filter((live) => live.handle).map((live) => live.handle.dispose()),
        ...retired.map((entry) => entry.handle.dispose()),
      ])
    }
    await Promise.allSettled([...this.#writes])
    await this.#store.flush()
    this.#events.removeAllListeners()
  }

  // ---- agent lifecycle -------------------------------------------------

  #setup(key, fallbackPresetId, model) {
    const mount = createPresetSetup(this.#ctx, {
      configuredPresetId: this.#configuredPresetId,
      fallbackPresetId,
    })
    return async (agentCtx, agent) => {
      await mount(agentCtx, agent)
      await this.#selectModel(agent, model)
      if (this.#approval) {
        this.#approval.attach(agentCtx, agent, {
          peer: key,
          turnOf: () => this.#activeTurn(agent.session?.id),
        })
      }
    }
  }

  /** Apply the peer's model override to the next step (dsh session model selection). */
  async #selectModel(agent, model) {
    if (typeof model !== 'string' || model === '') return false
    const select = agent?.model?.select
    if (typeof select !== 'function') return false
    let current
    try {
      current = agent.model.current?.()
    } catch {
      current = undefined
    }
    const provider = current?.provider ?? this.#agentOptions?.provider
    if (typeof provider !== 'string' || provider === '') return false
    try {
      await select.call(agent.model, { provider, model })
      return true
    } catch (err) {
      this.#log('warn', `weixin model selection failed: ${err?.message ?? 'error'}`)
      return false
    }
  }

  #agentOptionsFor(state) {
    const base = this.#agentOptions
    if (!base) return undefined
    const model =
      typeof state?.model === 'string' && state.model !== '' ? state.model : base.model
    return model === base.model ? base : { ...base, model }
  }

  /**
   * Record the preset the currently open Session runs (`sessionPreset`) without
   * touching the peer's explicit choice (`presetId`, issue #93). The session log
   * stays authoritative for *this* session; `presetId` stays authoritative for
   * the *next* one, so a restart cannot revert a `/preset` made after the last
   * `/new`.
   */
  #withSessionPreset(state, recorded) {
    const previous =
      typeof state?.sessionPreset === 'string' && state.sessionPreset !== ''
        ? state.sessionPreset
        : state?.presetId
    const sessionPreset = recorded ?? previous ?? this.#configuredPresetId
    return { ...state, sessionPreset }
  }

  #withoutInitiator(operation) {
    const agents = this.#ctx.agents
    return typeof agents.withoutInitiator === 'function'
      ? agents.withoutInitiator(operation)
      : operation()
  }

  /** Newest turn currently open for one session, used by the approval answerer. */
  #activeTurn(sessionId) {
    const turns = sessionId ? this.#turns.get(sessionId) : undefined
    if (!turns || turns.size === 0) return undefined
    let latest
    for (const turn of turns.keys()) {
      if (latest === undefined || turn > latest) latest = turn
    }
    return latest
  }

  #agentAlive(live) {
    const get = this.#ctx.agents?.get
    if (typeof get !== 'function') return true
    try {
      return get.call(this.#ctx.agents, live.agent.session.id) === live.agent
    } catch {
      return false
    }
  }

  async #openAgent(key) {
    const current = this.#live.get(key)
    if (current && this.#agentAlive(current)) return current
    if (current) this.#untrack(key)

    const state = await this.#store.get(key)
    if (state?.sessionId) {
      if (state.pending === true) {
        // /new or auto-new moved the mapping; nothing exists for it yet.
        return this.#createAgent(key, {
          base: state,
          generation: state.generation ?? 0,
          sessionId: state.sessionId,
        })
      }
      const existing = this.#ctx.agents?.get?.(state.sessionId)
      if (existing) {
        const next = this.#withSessionPreset(state, recordedPreset(this.#ctx, existing.session))
        const live = this.#track(key, next, existing, null, true)
        if (next.presetId !== state.presetId || next.sessionPreset !== state.sessionPreset) {
          await this.#store.set(key, live.state)
        }
        return live
      }
      try {
        const handle = await this.#withoutInitiator(() =>
          this.#ctx.agents.resume({
            resumeSessionId: state.sessionId,
            ...(this.#agentOptionsFor(state) ? { agentOptions: this.#agentOptionsFor(state) } : {}),
            setup: this.#setup(key, state.presetId, state.model),
          }),
        )
        const presetId = recordedPreset(this.#ctx, handle.agent.session) ?? state.presetId
        const next = this.#withSessionPreset(state, presetId)
        const live = this.#track(key, next, handle.agent, handle, true)
        if (next.presetId !== state.presetId || next.sessionPreset !== state.sessionPreset) {
          await this.#store.set(key, live.state)
        }
        return live
      } catch (err) {
        this.#log(
          'warn',
          `weixin session resume failed for ${key}, creating a new session: ${err?.name ?? 'error'}`,
        )
        const generation = (state.generation ?? 0) + 1
        return this.#createAgent(key, {
          base: state,
          generation,
          sessionId: this.#sessionIdFactory(key, generation),
          replacedSessionId: state.sessionId,
          reason: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return this.#createAgent(key, {
      base: state,
      generation: state?.generation ?? 0,
      sessionId: typeof state?.sessionId === 'string' && state.sessionId !== ''
        ? state.sessionId
        : this.#sessionIdFactory(key, state?.generation ?? 0),
    })
  }

  async #createAgent(key, { base, generation, sessionId, replacedSessionId, reason }) {
    // The peer's own choice (`/preset`) outlives a failed resume: a recreated
    // session keeps the peer preset instead of silently falling back to the
    // configured default.
    const presetId = base?.presetId ?? this.#configuredPresetId
    // The plugin owns the default workspace; a create needs it to exist before
    // the session header records it. A resumed session keeps its header cwd.
    await mkdir(this.#cwd, { recursive: true, mode: 0o700 })
    const handle = await this.#withoutInitiator(() =>
      this.#ctx.agents.create({
        sessionId,
        ...(this.#agentOptionsFor(base) ? { agentOptions: this.#agentOptionsFor(base) } : {}),
        meta: { cwd: this.#cwd, agentPreset: presetId },
        setup: this.#setup(key, presetId, base?.model ?? this.#agentOptions?.model),
      }),
    )
    const now = this.#now()
    const entry = {
      sessionId,
      generation,
      presetId,
      sessionPreset: presetId,
      cwd: sessionCwd(handle.agent) ?? this.#cwd,
      model: base?.model ?? this.#agentOptions?.model ?? null,
      createdAt: base?.createdAt || now,
      lastActiveAt: now,
      turns: base?.turns ?? 0,
      title: base?.title ?? null,
    }
    await this.#store.set(key, entry)
    if (replacedSessionId) {
      this.#emit('session-recreated', {
        peer: key,
        oldSessionId: replacedSessionId,
        newSessionId: sessionId,
        reason: typeof reason === 'string' ? reason.slice(0, 300) : '',
      })
    }
    return this.#track(key, entry, handle.agent, handle, false)
  }

  #track(key, state, agent, handle, resumed) {
    const sessionId = agent?.session?.id ?? state.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('agent has no session id')
    }
    const cwd = sessionCwd(agent)
    const cwdChanged = typeof cwd === 'string' && cwd !== '' && cwd !== state.cwd
    if (typeof cwd === 'string' && cwd !== '') state.cwd = cwd
    const live = {
      key,
      state,
      agent,
      handle: handle ?? null,
      adopted: !handle,
      lastActiveAt: this.#now(),
    }
    this.#live.set(key, live)
    this.#bySession.set(sessionId, key)
    if (cwdChanged) this.#persist(live)
    this.#emit('session-opened', {
      peer: key,
      sessionId,
      resumed,
      // What this session actually runs, not the peer's choice for the next one.
      presetId: state.sessionPreset ?? state.presetId ?? this.#configuredPresetId,
    })
    return live
  }

  #untrack(key) {
    const live = this.#live.get(key)
    if (!live) return
    this.#live.delete(key)
    const sessionId = live.agent?.session?.id
    if (sessionId && this.#bySession.get(sessionId) === key) this.#bySession.delete(sessionId)
    if (sessionId) {
      this.#turns.delete(sessionId)
      this.#attempts.delete(sessionId)
    }
  }

  /**
   * Detach a live agent without disposing it. It stops receiving deliveries but
   * stays owned by the bridge so `sweepIdle()` can reap it once idle.
   */
  #retire(key, live) {
    const sessionId = live.agent?.session?.id
    const owned = Boolean(live.handle) && typeof sessionId === 'string' && sessionId !== ''
    this.#untrack(key)
    if (!owned || !this.#agentAlive(live)) return
    this.#retired.set(sessionId, {
      key,
      agent: live.agent,
      handle: live.handle,
      lastActiveAt: this.#now(),
    })
  }

  #persist(live) {
    const write = this.#store.set(live.key, live.state).catch((err) => {
      this.#log('warn', `weixin state update failed: ${err?.message ?? 'error'}`)
    })
    this.#writes.add(write)
    void write.finally(() => this.#writes.delete(write))
  }

  #serial(key, operation) {
    const previous = this.#chains.get(key) ?? Promise.resolve()
    const result = previous.then(operation)
    const settled = result.then(
      () => undefined,
      () => undefined,
    )
    this.#chains.set(key, settled)
    return result.finally(() => {
      if (this.#chains.get(key) === settled) this.#chains.delete(key)
    })
  }

  // ---- event projection ------------------------------------------------

  #onAgentStatus(payload) {
    const agent = payload?.agent
    const status = payload?.status
    const key = agent?.session?.id ? this.#bySession.get(agent.session.id) : undefined
    const live = key ? this.#live.get(key) : undefined
    if (!live || live.agent !== agent) return
    live.lastActiveAt = this.#now()
    this.#emit('agent-status', {
      peer: live.key,
      sessionId: agent.session.id,
      status: typeof status === 'string' ? status : agent.status,
    })
  }

  #onAgentDisposed(payload) {
    const agent = payload?.agent
    const sessionId = agent?.session?.id
    const retired = sessionId ? this.#retired.get(sessionId) : undefined
    if (retired && retired.agent === agent) this.#retired.delete(sessionId)
    const key = sessionId ? this.#bySession.get(sessionId) : undefined
    const live = key ? this.#live.get(key) : undefined
    if (live && live.agent === agent) this.#untrack(key)
  }

  #onAssistantStream(payload) {
    const agent = payload?.agent
    const frame = payload?.frame
    const sessionId = agent?.session?.id
    const key = sessionId ? this.#bySession.get(sessionId) : undefined
    const live = key ? this.#live.get(key) : undefined
    if (!live || live.agent !== agent || !frame) return
    live.lastActiveAt = this.#now()

    if (frame.type === 'start') {
      const previous = this.#attempts.get(sessionId)
      if (previous && !previous.finished) {
        this.#emit('assistant-end', {
          peer: live.key,
          sessionId,
          runId: previous.runId,
          turn: previous.turn,
          step: previous.step,
          attemptId: previous.attemptId,
          text: previous.text,
          outcome: { kind: 'abandoned' },
        })
      }
      const turnState = this.#ensureTurn(sessionId, frame.turn, live)
      const attempt = {
        attemptId: String(frame.attemptId ?? ''),
        revision: frame.revision,
        turn: frame.turn,
        step: frame.step,
        runId: turnState?.runId ?? this.#runIdFactory(),
        text: '',
        finished: false,
      }
      this.#attempts.set(sessionId, attempt)
      this.#emit('assistant-start', {
        peer: live.key,
        sessionId,
        runId: attempt.runId,
        turn: attempt.turn,
        step: attempt.step,
        attemptId: attempt.attemptId,
      })
      return
    }

    const attempt = this.#attempts.get(sessionId)
    if (!attempt) return

    if (frame.type === 'chunk') {
      const chunk = frame.chunk
      if (!chunk) return
      if (chunk.type === 'text-delta') {
        const text = typeof chunk.text === 'string' ? chunk.text : ''
        if (text === '') return
        attempt.text += text
        this.#emit('assistant-delta', {
          peer: live.key,
          sessionId,
          runId: attempt.runId,
          turn: attempt.turn,
          step: attempt.step,
          attemptId: attempt.attemptId,
          text,
          fullText: attempt.text,
        })
        return
      }
      if (chunk.type === 'tool-call-delta') {
        if (typeof chunk.id === 'string' && typeof chunk.name === 'string' && chunk.name !== '') {
          const turnState = this.#ensureTurn(sessionId, attempt.turn, live)
          turnState?.earlyTools.set(chunk.id, chunk.name)
        }
      }
      // reasoning-delta and every other chunk stay out of the Weixin reply.
      return
    }

    if (frame.type === 'end') {
      attempt.finished = true
      this.#attempts.delete(sessionId)
      this.#emit('assistant-end', {
        peer: live.key,
        sessionId,
        runId: attempt.runId,
        turn: attempt.turn,
        step: attempt.step,
        attemptId: attempt.attemptId,
        text: attempt.text,
        outcome: frame.outcome,
      })
    }
  }

  #onSessionEvent(session, event) {
    const sessionId = session?.id
    const key = sessionId ? this.#bySession.get(sessionId) : undefined
    const live = key ? this.#live.get(key) : undefined
    if (!live || !event || typeof event !== 'object') return
    live.lastActiveAt = this.#now()
    switch (event.type) {
      case 'turn/start':
        this.#ensureTurn(sessionId, Number(event.data?.turn), live)
        break
      case 'tool/call':
        this.#onToolCall(sessionId, live, event.data)
        break
      case 'tool/result':
        this.#onToolResult(sessionId, live, event.data)
        break
      case 'turn/end':
        this.#finishTurn(sessionId, live, event.data)
        break
      default:
        break
    }
  }

  #ensureTurn(sessionId, turn, live) {
    if (!Number.isSafeInteger(turn) || turn < 0) return null
    let turns = this.#turns.get(sessionId)
    if (!turns) {
      turns = new Map()
      this.#turns.set(sessionId, turns)
    }
    const existing = turns.get(turn)
    if (existing) return existing
    const state = {
      runId: this.#runIdFactory(),
      turn,
      tools: new Map(),
      earlyTools: new Map(),
      visible: 0,
      overflowCount: 0,
    }
    turns.set(turn, state)
    live.state.turns = (live.state.turns ?? 0) + 1
    live.state.lastActiveAt = live.lastActiveAt
    this.#persist(live)
    this.#emit('turn-start', {
      peer: live.key,
      sessionId,
      runId: state.runId,
      turn,
    })
    return state
  }

  #onToolCall(sessionId, live, data) {
    const turn = Number(data?.turn)
    const turnState = this.#ensureTurn(sessionId, turn, live)
    if (!turnState) return
    const callId = typeof data?.callId === 'string' ? data.callId : ''
    if (callId === '' || turnState.tools.has(callId)) return
    const early = turnState.earlyTools.get(callId)
    const toolName =
      typeof data?.name === 'string' && data.name !== ''
        ? data.name
        : (early ?? 'tool')
    const record = {
      callId,
      toolName,
      displayed: false,
      sequence: turnState.tools.size,
    }
    turnState.tools.set(callId, record)
    if (turnState.visible < MAX_VISIBLE_TOOL_PROGRESS) {
      turnState.visible += 1
      record.displayed = true
      this.#emit('tool-progress', {
        peer: live.key,
        sessionId,
        runId: turnState.runId,
        turn,
        step: Number(data?.step) || 0,
        phase: 'start',
        callId,
        toolName,
        status: 'start',
        sequence: record.sequence,
        displayed: true,
      })
      return
    }
    if (turnState.overflowCount > 0) return
    turnState.overflowCount = 1
    this.#emit('tool-overflow', {
      peer: live.key,
      sessionId,
      runId: turnState.runId,
      turn,
      count: 1,
      text: '仍在执行…',
    })
  }

  #onToolResult(sessionId, live, data) {
    const turn = Number(data?.turn)
    const turnState = this.#turns.get(sessionId)?.get(turn)
    const callId =
      typeof data?.message?.toolCallId === 'string'
        ? data.message.toolCallId
        : typeof data?.callId === 'string'
          ? data.callId
          : ''
    if (!turnState || callId === '') return
    const record = turnState.tools.get(callId)
    if (!record || !record.displayed) return
    this.#emit('tool-progress', {
      peer: live.key,
      sessionId,
      runId: turnState.runId,
      turn,
      step: Number(data?.step) || 0,
      phase: 'end',
      callId,
      toolName: record.toolName,
      status: toolResultStatus(data),
      sequence: record.sequence,
      displayed: true,
    })
  }

  #finishTurn(sessionId, live, data) {
    const turn = Number(data?.turn)
    if (!Number.isSafeInteger(turn)) return
    const turns = this.#turns.get(sessionId)
    const state = turns?.get(turn)
    if (!state) return
    turns.delete(turn)
    this.#emit('turn-end', {
      peer: live.key,
      sessionId,
      runId: state.runId,
      turn,
      reason: data?.reason,
    })
    // A turn can be split into several assistant attempts by tool calls; only
    // quiescence proves no further frame belongs to it.
    Promise.resolve()
      .then(() => live.agent.whenIdle())
      .then(() => {
        this.#emit('turn-idle', {
          peer: live.key,
          sessionId,
          runId: state.runId,
          turn,
        })
      })
      .catch((err) => {
        this.#log('warn', `weixin turn idle wait failed: ${err?.message ?? 'error'}`)
      })
  }

  #emit(name, payload) {
    for (const listener of this.#events.listeners(name)) {
      try {
        listener(payload)
      } catch (err) {
        this.#log('warn', `weixin bridge listener for ${name} failed: ${err?.message ?? 'error'}`)
      }
    }
  }
}

const MEDIA_LABELS = {
  image: '图片',
  file: '文件',
  video: '视频',
  voice: '语音',
}

/**
 * v1 inbound media contract (001 §4.2.1): append the saved, read-only path to
 * the model-facing text instead of pretending the model can see the bytes.
 * Native attachment blocks are deliberately deferred to v1.1.
 */
export function formatInboundBody(message) {
  const base =
    typeof message.body === 'string' && message.body !== ''
      ? message.body
      : typeof message.text === 'string'
        ? message.text
        : ''
  const lines = base === '' ? [] : [base]
  for (const item of Array.isArray(message.items) ? message.items : []) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.path !== 'string' || item.path === '') continue
    const label = MEDIA_LABELS[item.kind] ?? '附件'
    const name =
      typeof item.name === 'string' && item.name !== '' && item.kind === 'file'
        ? ` ${item.name}`
        : ''
    lines.push(`[${label}]${name} 已保存：${item.path}`)
  }
  return lines.join('\n')
}

function sessionCwd(agent) {
  const value = agent?.session?.header?.cwd
  return typeof value === 'string' && value !== '' ? value : undefined
}

function normalizeAgentOptions(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') throw new TypeError('agentOptions must be an object')
  const provider = value.provider
  const model = value.model
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    throw new TypeError('agentOptions requires provider and model')
  }
  return { ...value, provider, model }
}
