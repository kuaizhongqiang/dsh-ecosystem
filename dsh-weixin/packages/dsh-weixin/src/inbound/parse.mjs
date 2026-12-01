/**
 * Inbound getupdates normalization (issue #69).
 *
 * Pure functions only: no network, no filesystem. Media references are kept as
 * descriptors; `media.mjs` resolves them into local files. Field names follow
 * 002-ilink-protocol.md §4, but snake_case and camelCase aliases are both
 * accepted because the upstream clients have emitted both spellings.
 */

/** proto: WeixinMessage.message_type */
export const MessageType = Object.freeze({
  NONE: 0,
  USER: 1,
  BOT: 2,
})

/** proto: MessageItem.type */
export const ItemType = Object.freeze({
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
  TOOL_CALL_START: 11,
  TOOL_CALL_RESULT: 12,
})

/** Body placeholder used when an item cannot contribute text. */
export const ITEM_LABELS = Object.freeze({
  [ItemType.IMAGE]: '[图片]',
  [ItemType.VOICE]: '[语音]',
  [ItemType.FILE]: '[文件]',
  [ItemType.VIDEO]: '[视频]',
})

const UNSUPPORTED_LABEL = '[不支持的消息]'

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function asString(value) {
  return value === null || value === undefined ? '' : String(value)
}

function asNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return ''
}

/**
 * Read a CDN media reference from a snake_case or camelCase payload.
 * Returns null when the payload has neither an encrypted query param nor a
 * full URL — an aesKey alone is not a resolvable media reference.
 *
 * @param {unknown} raw
 * @returns {{encryptQueryParam: string, aesKey: string, fullUrl: string, encryptType: number} | null}
 */
export function readCdnMedia(raw) {
  const media = asObject(raw)
  const encryptQueryParam = firstNonEmptyString(
    media.encrypt_query_param,
    media.encryptQueryParam,
  )
  const fullUrl = firstNonEmptyString(media.full_url, media.fullUrl)
  if (!encryptQueryParam && !fullUrl) return null
  return {
    encryptQueryParam,
    aesKey: firstNonEmptyString(media.aes_key, media.aesKey),
    fullUrl,
    encryptType: asNumber(media.encrypt_type ?? media.encryptType) ?? 0,
  }
}

/**
 * Normalize one MessageItem. Unknown/empty item types become `unsupported`
 * so the body still tells the model that something arrived.
 *
 * @param {unknown} raw
 * @returns {object | null} null only for a non-object item
 */
export function parseItem(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const item = asObject(raw)
  const itemType = asNumber(item.type)

  switch (itemType) {
    case ItemType.TEXT: {
      const textItem = asObject(item.text_item ?? item.textItem)
      return {
        kind: 'text',
        itemType,
        text: asString(textItem.text),
      }
    }
    case ItemType.IMAGE: {
      const image = asObject(item.image_item ?? item.imageItem)
      const media = readCdnMedia(image.media)
      return {
        kind: 'image',
        itemType,
        media,
        // image_item.aeskey is a raw 16-byte hex string; media.aes_key is
        // base64 (of either raw bytes or a hex string). Prefer the first.
        aesKey: firstNonEmptyString(image.aeskey, image.aesKey, media?.aesKey),
      }
    }
    case ItemType.VOICE: {
      const voice = asObject(item.voice_item ?? item.voiceItem)
      return {
        kind: 'voice',
        itemType,
        text: asString(voice.text),
        media: readCdnMedia(voice.media),
        encodeType: asNumber(voice.encode_type ?? voice.encodeType),
        sampleRate: asNumber(voice.sample_rate ?? voice.sampleRate),
      }
    }
    case ItemType.FILE: {
      const file = asObject(item.file_item ?? item.fileItem)
      return {
        kind: 'file',
        itemType,
        media: readCdnMedia(file.media),
        name: firstNonEmptyString(file.file_name, file.fileName),
      }
    }
    case ItemType.VIDEO: {
      const video = asObject(item.video_item ?? item.videoItem)
      return {
        kind: 'video',
        itemType,
        media: readCdnMedia(video.media),
      }
    }
    default:
      return {
        kind: 'unsupported',
        itemType,
      }
  }
}

/**
 * Normalize getupdates `msgs[]`. `item_list` order is preserved.
 *
 * @param {unknown} raw
 * @param {{accountId?: string}} [options]
 * @returns {object}
 */
export function normalizeMessage(raw, options = {}) {
  const msg = asObject(raw)
  const items = []
  for (const rawItem of Array.isArray(msg.item_list) ? msg.item_list : []) {
    const parsed = parseItem(rawItem)
    if (parsed) items.push(parsed)
  }

  const bodyParts = []
  const textParts = []
  for (const item of items) {
    if (item.kind === 'text') {
      if (item.text) {
        bodyParts.push(item.text)
        textParts.push(item.text)
      }
      continue
    }
    if (item.kind === 'voice') {
      if (item.text) {
        bodyParts.push(item.text)
        textParts.push(item.text)
      } else {
        bodyParts.push(ITEM_LABELS[ItemType.VOICE])
      }
      continue
    }
    if (item.kind === 'unsupported') {
      bodyParts.push(UNSUPPORTED_LABEL)
      continue
    }
    bodyParts.push(ITEM_LABELS[item.itemType] ?? '')
  }

  return {
    id: messageKey(msg),
    accountId: asString(options.accountId),
    messageType: asNumber(msg.message_type ?? msg.messageType),
    fromUserId: asString(msg.from_user_id ?? msg.fromUserId),
    toUserId: asString(msg.to_user_id ?? msg.toUserId),
    timestamp: asNumber(msg.create_time_ms ?? msg.createTimeMs),
    contextToken: asString(msg.context_token ?? msg.contextToken),
    items,
    text: textParts.join('\n'),
    body: bodyParts.filter(Boolean).join('\n'),
    hasMedia: items.some((item) => item.media !== null && item.media !== undefined),
  }
}

/**
 * Stable dedupe key for an inbound message: top-level message_id, then the
 * first item.msg_id. Missing IDs return null (caller must not dedupe).
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function messageKey(raw) {
  const msg = asObject(raw)
  const topLevel = asString(msg.message_id ?? msg.messageId).trim()
  if (topLevel) return topLevel
  for (const item of Array.isArray(msg.item_list) ? msg.item_list : []) {
    const payload = asObject(item)
    const itemId = asString(payload.msg_id ?? payload.msgId).trim()
    if (itemId) return itemId
  }
  return null
}

/**
 * Only user messages are processed (002 §3). A missing message_type is treated
 * as a user message so hand-written fixtures and older servers still work.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isUserMessage(raw) {
  const msg = asObject(raw)
  const type = asNumber(msg.message_type ?? msg.messageType)
  return type === null || type === MessageType.USER
}
