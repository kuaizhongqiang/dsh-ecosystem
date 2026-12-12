/**
 * Binding control message (design §4.3.1).
 *
 * The App sends one `session/prompt` whose first line is the marker
 * `DSH_HARMONY_BIND_V1` followed by a JSON body. The plugin recognizes it on
 * the `agent/pre-step` waterfall, validates the slot binding, and returns
 * `{ kind: 'reject' }` so the message never enters the chat transcript and no
 * assistant reply is produced.
 *
 * Everything here is pure: no filesystem, no network, no dsh import. That
 * keeps the binding path unit-testable without a harness.
 */

import { BIND_MARKER } from './pairing.mjs'

/**
 * Extract the plain text of one session message (`content` parts).
 * @param {unknown} message
 * @returns {string}
 */
export function extractMessageText(message) {
  if (typeof message === 'string') return message
  if (message === null || typeof message !== 'object') return ''
  if (typeof message.text === 'string') return message.text
  const content = Array.isArray(message.content) ? message.content : []
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
    } else if (part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text)
    }
  }
  return parts.join('\n')
}

/**
 * Parse a control message body. Returns null for ordinary chat text.
 * @param {string} text
 * @returns {{ marker: string, payload: object } | null}
 */
export function parseBindText(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trimStart()
  if (!trimmed.startsWith(BIND_MARKER)) return null
  const body = trimmed.slice(BIND_MARKER.length).trim()
  if (body === '') return null
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return { marker: BIND_MARKER, payload: {} }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { marker: BIND_MARKER, payload: {} }
  }
  return { marker: BIND_MARKER, payload: parsed }
}

/**
 * Parse a bind payload delivered as raw JSON or base64url JSON (the CLI
 * fallback used when the pre-step hook is not wired yet).
 * @param {string} text
 * @returns {object|null}
 */
export function parseBindPayloadText(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const candidate = text.trim()
  try {
    return JSON.parse(candidate)
  } catch {
    // Fall through to base64url.
  }
  try {
    const decoded = Buffer.from(candidate, 'base64url').toString('utf8')
    const parsed = JSON.parse(decoded)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Find the first binding control message in a pre-step batch.
 * @param {unknown[]} messages
 * @returns {{ payload: object, index: number } | null}
 */
export function findBindMessage(messages) {
  if (!Array.isArray(messages)) return null
  for (let index = 0; index < messages.length; index += 1) {
    const parsed = parseBindText(extractMessageText(messages[index]))
    if (parsed !== null) return { payload: parsed.payload, index }
  }
  return null
}

/**
 * Build the `agent/pre-step` listener.
 *
 * Returning `{ kind: 'reject' }` from a pre-step listener closes the turn
 * without admitting the message; `next()` keeps ordinary chat untouched.
 *
 * @param {object} options
 * @param {ReturnType<import('./pairing.mjs').createPairingService>} options.pairing
 * @param {(level: string, message: string, meta?: object) => void} [options.log]
 * @param {(agent: unknown) => string} [options.sessionIdOf]
 * @returns {(payload: object, next: () => Promise<unknown>) => Promise<unknown>}
 */
export function createBindingListener(options) {
  const pairing = options?.pairing
  if (!pairing || typeof pairing.confirm !== 'function') {
    throw new TypeError('createBindingListener requires a pairing service')
  }
  const log = typeof options.log === 'function' ? options.log : () => {}
  const sessionIdOf = typeof options.sessionIdOf === 'function' ? options.sessionIdOf : () => ''

  return async function onAgentPreStep(payload, next) {
    const found = findBindMessage(payload?.messages)
    if (found === null) return next()
    let sessionId = ''
    try {
      sessionId = sessionIdOf(payload?.agent) ?? ''
    } catch {
      sessionId = ''
    }
    try {
      const result = await pairing.confirm(found.payload, { sessionId })
      log(result.ok ? 'info' : 'warn', 'harmony bind control message handled', {
        ok: result.ok,
        code: result.code ?? null,
        slotIdPrefix: result.slotIdPrefix ?? null,
        deviceKeyPrefix: result.deviceKeyPrefix ?? null,
      })
    } catch (error) {
      log('error', 'harmony bind control message failed', { code: error?.code ?? 'ERROR' })
    }
    // The control message is never shown in the transcript and never answered.
    return { kind: 'reject' }
  }
}
