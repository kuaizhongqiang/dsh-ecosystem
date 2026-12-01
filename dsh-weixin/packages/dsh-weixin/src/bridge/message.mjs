/**
 * Model-facing user messages for the Weixin session bridge (issue #70).
 *
 * The bridge runs inside the dsh host but stays dependency-free at module
 * level, so it mints the same identified `UserMessage` shape the harness'
 * `createUserMessage()` produces: stable id, role, block array, and a
 * producer source. Freezing mirrors the harness contract and catches accidental
 * mutation before the message reaches the inbox.
 */

import { randomUUID } from 'node:crypto'

/**
 * @param {string} text
 * @param {object} [options]
 * @param {string} [options.messageId] - stable id (an inbound message id); defaults to a UUID.
 * @param {readonly object[]} [options.content] - explicit model-facing blocks; overrides text.
 * @param {object} [options.source] - producer source; defaults to `{ kind: 'user' }`.
 * @returns {{ id: string, role: 'user', content: readonly object[], source: object }}
 */
export function createTextMessage(text, options = {}) {
  const content =
    Array.isArray(options.content) && options.content.length > 0
      ? options.content
      : [{ type: 'text', text: typeof text === 'string' ? text : String(text ?? '') }]
  const source =
    options.source && typeof options.source === 'object'
      ? { ...options.source }
      : { kind: 'user' }
  if (typeof source.kind !== 'string' || source.kind === '') source.kind = 'user'
  return Object.freeze({
    id:
      typeof options.messageId === 'string' && options.messageId !== ''
        ? options.messageId
        : randomUUID(),
    role: 'user',
    content: Object.freeze(content.map((block) => Object.freeze({ ...block }))),
    source: Object.freeze(source),
  })
}
