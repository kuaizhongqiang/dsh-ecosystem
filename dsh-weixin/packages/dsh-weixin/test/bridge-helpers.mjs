/** Fakes for the session-bridge tests. No network, no harness dependency. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export class FakeAgent {
  constructor(context, sessionId, cwd) {
    this.context = context
    this.session = { id: sessionId, header: cwd === undefined ? {} : { cwd } }
    this.status = 'idle'
    this.followups = []
    this.cancels = []
    this.disposed = false
  }

  followup(message) {
    this.followups.push(message)
    this.#status('running')
  }

  cancel(cause, options) {
    this.cancels.push({ cause, options })
    this.#status('idle')
  }

  async whenIdle() {
    return undefined
  }

  finishTurn() {
    this.#status('idle')
  }

  #status(next) {
    if (this.status === next) return
    this.status = next
    this.context.emit('agent/status', { agent: this, status: next })
  }
}

/**
 * Minimal context with the seams the bridge uses: `agents`, `agentPresets`,
 * and `on`. Sessions are "persisted" in `sessions` so resume works across
 * bridge instances.
 */
export class FakeContext {
  constructor() {
    this.handlers = new Map()
    this.sessions = new Map()
    this.liveAgents = new Map()
    this.mounts = []
    this.createCalls = []
    this.resumeCalls = []
    this.failResume = null
    this.createDelay = 0
    this.seq = 0

    this.agentPresets = {
      mount: async (agentCtx, presetId) => {
        this.mounts.push({ agentCtx, presetId })
      },
      presetForSession: (session) => this.sessions.get(session?.id)?.presetId ?? null,
    }

    this.agents = {
      get: (sessionId) => this.liveAgents.get(sessionId),
      withoutInitiator: (operation) => operation(),
      create: async (options) => {
        this.createCalls.push(options)
        if (this.createDelay > 0) await new Promise((resolve) => setTimeout(resolve, this.createDelay))
        const sessionId = options.sessionId
        if (this.liveAgents.has(sessionId)) throw new Error(`session ${sessionId} is already live`)
        const agent = new FakeAgent(this, sessionId, options.meta?.cwd)
        this.sessions.set(sessionId, {
          presetId: options.meta?.agentPreset ?? null,
          cwd: options.meta?.cwd,
          events: [],
        })
        if (typeof options.setup === 'function') await options.setup({ scope: sessionId }, agent)
        this.liveAgents.set(sessionId, agent)
        return {
          agent,
          dispose: async () => {
            agent.disposed = true
            this.liveAgents.delete(sessionId)
            this.emit('agent/disposed', { agent })
          },
        }
      },
      resume: async (options) => {
        this.resumeCalls.push(options)
        if (this.failResume) throw this.failResume
        const sessionId = options.resumeSessionId
        const stored = this.sessions.get(sessionId)
        if (!stored) throw new Error(`session ${sessionId} not found`)
        if (this.liveAgents.has(sessionId)) throw new Error(`session ${sessionId} is already live`)
        const agent = new FakeAgent(this, sessionId, stored.cwd)
        if (typeof options.setup === 'function') await options.setup({ scope: sessionId }, agent)
        this.liveAgents.set(sessionId, agent)
        return {
          agent,
          dispose: async () => {
            agent.disposed = true
            this.liveAgents.delete(sessionId)
            this.emit('agent/disposed', { agent })
          },
        }
      },
    }
  }

  on(name, handler) {
    let list = this.handlers.get(name)
    if (!list) {
      list = []
      this.handlers.set(name, list)
    }
    list.push(handler)
    return () => {
      const current = this.handlers.get(name) ?? []
      const index = current.indexOf(handler)
      if (index >= 0) current.splice(index, 1)
    }
  }

  emit(name, ...args) {
    for (const handler of this.handlers.get(name) ?? []) handler(...args)
  }

  emitStream(agent, frame) {
    this.emit('agent/assistant-stream', { agent, frame })
  }

  emitSession(agent, event) {
    this.emit('session/event', agent.session, event)
  }
}

export function textResponse(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (char) => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** A temp directory; callers own cleanup (register it after any bridge close). */
export async function makeTempDir() {
  return mkdtemp(join(tmpdir(), 'dsh-weixin-bridge-'))
}

export async function removeTempDir(dir) {
  await rm(dir, { recursive: true, force: true })
}

/** Collect bridge events in arrival order. */
export function collectEvents(bridge, names) {
  const seen = []
  for (const name of names) {
    bridge.on(name, (payload) => seen.push({ name, payload }))
  }
  return seen
}
