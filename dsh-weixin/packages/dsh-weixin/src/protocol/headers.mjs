/**
 * iLink request headers and `base_info` (issue #67, 002 §2).
 *
 * Wire facts (verified against the upstream implementation):
 *   - `X-WECHAT-UIN` is `base64("<random uint32 as decimal>")`, recomputed for
 *     every request;
 *   - `iLink-App-ClientVersion` is `0x00MMNNPP` (major<<16 | minor<<8 | patch);
 *   - `iLink-App-Id` comes from the upstream package's `ilink_appid` (`bot`);
 *   - `Authorization: Bearer <bot_token>` is only sent for bot APIs, not for
 *     the QR login GET.
 */

import { randomBytes } from 'node:crypto'

import {
  DEFAULT_APP_ID,
  DEFAULT_BOT_AGENT,
  DEFAULT_CHANNEL_VERSION,
} from './constants.mjs'

const BOT_AGENT_MAX_BYTES = 256
const PRODUCT_RE = /^[A-Za-z0-9_.-]{1,32}\/[A-Za-z0-9_.+-]{1,32}$/
const COMMENT_RE = /^[\x20-\x27\x2a-\x7e]{1,64}$/

/**
 * Encode a dotted version as the uint32 `iLink-App-ClientVersion`.
 * e.g. `"2.4.10"` -> 0x02040a = 132106.
 */
export function encodeClientVersion(version) {
  const parts = String(version ?? '').split('.')
  const major = Number.parseInt(parts[0] ?? '0', 10)
  const minor = Number.parseInt(parts[1] ?? '0', 10)
  const patch = Number.parseInt(parts[2] ?? '0', 10)
  return (
    (((Number.isFinite(major) ? major : 0) & 0xff) << 16) |
    (((Number.isFinite(minor) ? minor : 0) & 0xff) << 8) |
    ((Number.isFinite(patch) ? patch : 0) & 0xff)
  )
}

/** `base64(String(randomUint32))`; one fresh value per request. */
export function randomWechatUin(randomUint32) {
  const value =
    typeof randomUint32 === 'function' ? randomUint32() : randomBytes(4).readUInt32BE(0)
  const uint32 = Number(value) >>> 0
  return Buffer.from(String(uint32), 'utf8').toString('base64')
}

/**
 * Sanitize `bot_agent` to a UA-style, ASCII, <=256-byte string.
 * Invalid tokens are dropped; an empty result falls back to the default.
 */
export function sanitizeBotAgent(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_BOT_AGENT
  const tokens = raw.trim().split(/\s+/)
  const accepted = []
  let pendingProduct = null

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.startsWith('(') && !token.endsWith(')')) {
      // Greedily re-attach multi-word comments.
      let joined = token
      while (index + 1 < tokens.length && !joined.endsWith(')')) {
        index += 1
        joined += ` ${tokens[index]}`
      }
      if (pendingProduct && joined.startsWith('(') && joined.endsWith(')')) {
        const inner = joined.slice(1, -1)
        if (COMMENT_RE.test(inner)) {
          accepted.push(`${pendingProduct} (${inner})`)
          pendingProduct = null
          continue
        }
      }
      if (pendingProduct) {
        accepted.push(pendingProduct)
        pendingProduct = null
      }
      continue
    }

    if (token.startsWith('(') && token.endsWith(')')) {
      const inner = token.slice(1, -1)
      if (pendingProduct && COMMENT_RE.test(inner)) {
        accepted.push(`${pendingProduct} (${inner})`)
        pendingProduct = null
      } else if (pendingProduct) {
        accepted.push(pendingProduct)
        pendingProduct = null
      }
      continue
    }

    if (pendingProduct) {
      accepted.push(pendingProduct)
      pendingProduct = null
    }
    if (PRODUCT_RE.test(token)) pendingProduct = token
  }
  if (pendingProduct) accepted.push(pendingProduct)
  if (accepted.length === 0) return DEFAULT_BOT_AGENT

  const joined = accepted.join(' ')
  if (Buffer.byteLength(joined, 'utf8') <= BOT_AGENT_MAX_BYTES) return joined

  const truncated = []
  let length = 0
  for (const token of accepted) {
    const extra = Buffer.byteLength(token, 'utf8') + (truncated.length === 0 ? 0 : 1)
    if (length + extra > BOT_AGENT_MAX_BYTES) break
    truncated.push(token)
    length += extra
  }
  return truncated.length > 0 ? truncated.join(' ') : DEFAULT_BOT_AGENT
}

/** Build `base_info` for a request body. Pass `botAgent: null` to omit it. */
export function buildBaseInfo(options = {}) {
  const channelVersion =
    typeof options.channelVersion === 'string' && options.channelVersion.trim() !== ''
      ? options.channelVersion.trim()
      : DEFAULT_CHANNEL_VERSION
  const info = { channel_version: channelVersion }
  if (options.botAgent !== null) {
    info.bot_agent = sanitizeBotAgent(options.botAgent)
  }
  return info
}

/** Headers sent on every request, including unauthenticated login calls. */
export function buildCommonHeaders(options = {}) {
  const appId =
    typeof options.appId === 'string' && options.appId.trim() !== ''
      ? options.appId.trim()
      : DEFAULT_APP_ID
  const clientVersion = options.clientVersion ?? DEFAULT_CHANNEL_VERSION
  return {
    'iLink-App-Id': appId,
    'iLink-App-ClientVersion': String(encodeClientVersion(clientVersion)),
  }
}

/** Full JSON POST headers (adds Authorization only when a token exists). */
export function buildHeaders(options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(options.randomUint32),
    ...buildCommonHeaders(options),
  }
  if (typeof options.token === 'string' && options.token.trim() !== '') {
    headers.Authorization = `Bearer ${options.token.trim()}`
  }
  return headers
}
