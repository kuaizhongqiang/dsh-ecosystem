/**
 * Inbound pipeline (issue #69).
 *
 * Batch contract (002 §8.2): messages are normalized, media is resolved, and
 * each message is delivered through `onMessage` *before* the new
 * `get_updates_buf` is committed. A crash mid-batch re-fetches the batch; ids
 * already delivered are dropped by the dedupe store, so the result is
 * at-least-once delivery without message loss.
 */

import { createDedupeStore } from './dedupe.mjs'
import { resolveMediaItems } from './media.mjs'
import { isUserMessage, messageKey, normalizeMessage } from './parse.mjs'

/** Thrown when the downstream session bridge rejects a message. */
export class InboundDeliveryError extends Error {
  constructor(messageId, cause) {
    super(`inbound message ${messageId ?? '<no-id>'} delivery failed`, { cause })
    this.name = 'InboundDeliveryError'
    this.code = 'INBOUND_DELIVERY_FAILED'
    this.messageId = messageId
  }
}

/**
 * Process one getupdates response.
 *
 * @param {object} response - { ret, msgs, get_updates_buf }
 * @param {object} deps
 * @param {string} deps.accountId
 * @param {(message: object) => Promise<void>} deps.onMessage
 * @param {{ set: (buf: string) => Promise<void> }} deps.cursor
 * @param {object} [deps.dedupe] - createDedupeStore() compatible
 * @param {string} [deps.dshHome]
 * @param {number} [deps.maxBytes]
 * @param {string} [deps.cdnBaseUrl]
 * @param {Function} [deps.fetch]
 * @param {Function} [deps.transcodeVoice]
 * @param {Function} [deps.log]
 * @returns {Promise<object>} stats
 */
export async function processUpdates(response, deps = {}) {
  if (typeof deps.onMessage !== 'function') {
    throw new TypeError('processUpdates requires an onMessage(message) function')
  }
  if (!deps.cursor || typeof deps.cursor.set !== 'function') {
    throw new TypeError('processUpdates requires cursor.set(buf)')
  }

  const dedupe = deps.dedupe ?? createDedupeStore()
  const stats = {
    received: 0,
    delivered: 0,
    duplicates: 0,
    ignored: 0,
    cursorCommitted: false,
    skipped: null,
  }

  if (!response || typeof response !== 'object') {
    stats.skipped = 'invalid-response'
    return stats
  }
  if (response.ret !== undefined && response.ret !== null && response.ret !== 0) {
    // API-level failure: keep the old cursor so the batch is retried.
    stats.skipped = 'ret'
    return stats
  }

  const messages = Array.isArray(response.msgs) ? response.msgs : []
  for (const rawMessage of messages) {
    stats.received += 1

    if (!isUserMessage(rawMessage)) {
      stats.ignored += 1
      continue
    }

    const key = messageKey(rawMessage)
    if (key && (await dedupe.has(key))) {
      stats.duplicates += 1
      continue
    }

    const parsed = normalizeMessage(rawMessage, { accountId: deps.accountId })
    if (parsed.items.length === 0 && parsed.body === '') {
      stats.ignored += 1
      continue
    }

    const resolved = await resolveMediaItems(parsed, {
      ...deps,
      accountId: deps.accountId,
    })

    try {
      await deps.onMessage(resolved)
    } catch (err) {
      throw new InboundDeliveryError(key, err)
    }

    if (key) await dedupe.remember(key)
    stats.delivered += 1
  }

  const nextCursor =
    typeof response.get_updates_buf === 'string' ? response.get_updates_buf : ''
  if (nextCursor !== '') {
    await deps.cursor.set(nextCursor)
    stats.cursorCommitted = true
  }
  return stats
}
