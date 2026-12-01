/**
 * Inbound media resolution (issue #69).
 *
 * Handles the iLink CDN flow from 002-ilink-protocol.md §4: download the
 * encrypted payload, AES-128-ECB decrypt it, enforce a size cap, and persist
 * it under `$DSH_HOME/weixin/media/<account>/<date>/` with a basename-safe
 * filename (003-security.md §5).
 *
 * Every failure is surfaced as an `error` code on the attachment instead of
 * throwing, so the message text still reaches the session (degradation).
 * Network access is injected (`deps.fetch`) and tests never touch the network.
 */

import { createDecipheriv, createCipheriv, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'

export const DEFAULT_MAX_MEDIA_BYTES = 25 * 1024 * 1024
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

/** Errors carry a stable code so the pipeline can degrade by category. */
export class MediaError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{cause?: unknown}} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'MediaError'
    this.code = code
  }
}

const MIME_BY_EXTENSION = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.silk': 'audio/silk',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.bin': 'application/octet-stream',
})

/** Resolve `$DSH_HOME` with the same fallback as the rest of the ecosystem. */
export function resolveDshHome(value) {
  const configured =
    typeof value === 'string' && value.trim() !== ''
      ? value
      : typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
        ? process.env.DSH_HOME
        : join(homedir(), '.dsh')
  return resolve(configured)
}

/** Make an arbitrary id safe to use as a single path segment. */
export function sanitizeSegment(value, fallback = 'default', maxLength = 64) {
  const cleaned = String(value ?? '')
    .replace(/[^A-Za-z0-9._@-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, maxLength)
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  return cleaned
}

/**
 * Turn a sender-provided filename into a single safe basename. Backslashes
 * are treated as separators (Windows clients), control characters and
 * Windows-reserved characters are removed, leading dots are stripped, and
 * the length is bounded while keeping the extension.
 */
export function safeBasename(value, fallback = 'attachment') {
  let base = String(value ?? '').replace(/\\/g, '/')
  base = base.slice(base.lastIndexOf('/') + 1)
  base = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^\.+/, '')
  if (!base || base === '.' || base === '..') return fallback
  if (base.length > 120) {
    const ext = extname(base).slice(0, 16)
    const stem = base.slice(0, Math.max(1, 120 - ext.length))
    base = `${stem}${ext}`
  }
  return base
}

/**
 * Parse the three aes_key encodings seen in the wild:
 *  - 32-char hex string (image_item.aeskey),
 *  - base64(raw 16 bytes),
 *  - base64(32-char hex string)   (file/voice/video media.aes_key).
 */
export function parseAesKey(value) {
  const text = String(value ?? '').trim()
  if (text === '') throw new MediaError('MISSING_AES_KEY', 'media aes key is empty')
  if (/^[0-9a-fA-F]{32}$/.test(text)) return Buffer.from(text, 'hex')

  const decoded = Buffer.from(text, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32) {
    const ascii = decoded.toString('latin1')
    if (/^[0-9a-fA-F]{32}$/.test(ascii)) return Buffer.from(ascii, 'hex')
  }
  throw new MediaError('INVALID_AES_KEY', 'media aes key must decode to 16 bytes')
}

/** AES-128-ECB decrypt (PKCS7 padding, Node's default). */
export function decryptAesEcb(ciphertext, key) {
  if (!Buffer.isBuffer(key) || key.length !== 16) {
    throw new MediaError('INVALID_AES_KEY', 'AES-128 key must be 16 bytes')
  }
  if (!Buffer.isBuffer(ciphertext) || ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new MediaError('DECRYPT_FAILED', 'ciphertext length is not a positive multiple of 16')
  }
  try {
    const decipher = createDecipheriv('aes-128-ecb', key, null)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch (err) {
    throw new MediaError('DECRYPT_FAILED', 'AES-128-ECB decryption failed', { cause: err })
  }
}

/** AES-128-ECB encrypt (used by fixtures/tests and later by media outbound). */
export function encryptAesEcb(plaintext, key) {
  if (!Buffer.isBuffer(key) || key.length !== 16) {
    throw new MediaError('INVALID_AES_KEY', 'AES-128 key must be 16 bytes')
  }
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

/** UTC date (YYYY-MM-DD) derived from the message timestamp, then `now()`. */
export function mediaDate(timestamp, now = Date.now) {
  const nowFn = typeof now === 'function' ? now : () => now
  const value = Number.isFinite(timestamp) ? timestamp : nowFn()
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return new Date(nowFn()).toISOString().slice(0, 10)
  return date.toISOString().slice(0, 10)
}

/** `$DSH_HOME/weixin/media/<account>/<date>`. */
export function mediaDirFor({ dshHome, accountId, timestamp, now = Date.now } = {}) {
  const nowFn = typeof now === 'function' ? now : () => now
  return join(
    resolveDshHome(dshHome),
    'weixin',
    'media',
    sanitizeSegment(accountId, 'default'),
    mediaDate(timestamp, nowFn),
  )
}

function mimeForPath(path) {
  return MIME_BY_EXTENSION[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

export function detectImageExtension(buffer) {
  if (!Buffer.isBuffer(buffer)) return null
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return '.png'
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return '.jpg'
  }
  if (buffer.length >= 6) {
    const head = buffer.subarray(0, 6).toString('ascii')
    if (head === 'GIF87a' || head === 'GIF89a') return '.gif'
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp'
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) return '.bmp'
  return null
}

export function detectVideoExtension(buffer) {
  if (!Buffer.isBuffer(buffer)) return null
  if (buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') return '.mp4'
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex'))) {
    return '.webm'
  }
  return null
}

/**
 * Build the CDN download URL. `full_url` (server-provided) wins; otherwise
 * fall back to `{cdnBaseUrl}/download?encrypted_query_param=...` (002 §4).
 */
export function buildDownloadUrl(media, cdnBaseUrl = DEFAULT_CDN_BASE_URL) {
  const fullUrl = String(media?.fullUrl ?? '').trim()
  const encryptedQueryParam = String(media?.encryptQueryParam ?? '').trim()
  let rawUrl
  if (fullUrl) {
    rawUrl = fullUrl
  } else if (encryptedQueryParam) {
    rawUrl = `${String(cdnBaseUrl).replace(/\/+$/, '')}/download?encrypted_query_param=${encodeURIComponent(
      encryptedQueryParam,
    )}`
  } else {
    throw new MediaError('MEDIA_MISSING', 'media has neither full_url nor encrypt_query_param')
  }

  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch (err) {
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'media URL is not a valid URL', { cause: err })
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', `media URL protocol ${parsed.protocol} is not allowed`)
  }
  if (parsed.username || parsed.password) {
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'media URL must not carry credentials')
  }
  return parsed.href
}

/**
 * Fetch with a hard byte cap. Checks Content-Length first, then aborts the
 * stream as soon as the accumulated size exceeds `maxBytes`.
 */
export async function fetchCapped(fetchImpl, url, maxBytes = DEFAULT_MAX_MEDIA_BYTES) {
  const limit =
    Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_MEDIA_BYTES
  let response
  try {
    response = await fetchImpl(url)
  } catch (err) {
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'media download request failed', { cause: err })
  }

  if (!response || typeof response.ok !== 'boolean') {
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'media download returned no response')
  }
  if (!response.ok) {
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', `media download returned HTTP ${response.status}`)
  }

  const contentLength = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(contentLength) && contentLength > limit) {
    throw new MediaError(
      'MEDIA_TOO_LARGE',
      `media Content-Length ${contentLength} exceeds limit ${limit}`,
    )
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    let buffer
    try {
      buffer = Buffer.from(await response.arrayBuffer())
    } catch (err) {
      throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'media body read failed', { cause: err })
    }
    if (buffer.length > limit) {
      throw new MediaError('MEDIA_TOO_LARGE', `media size ${buffer.length} exceeds limit ${limit}`)
    }
    return buffer
  }

  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > limit) {
        await reader.cancel().catch(() => {})
        throw new MediaError('MEDIA_TOO_LARGE', `media exceeds limit ${limit}`)
      }
      chunks.push(chunk)
    }
  } catch (err) {
    if (err instanceof MediaError) throw err
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'media body read failed', { cause: err })
  }
  return Buffer.concat(chunks)
}

/**
 * Download and decrypt one media reference. A missing aesKey means the payload
 * is plain (image fallback); callers decide whether that is acceptable.
 *
 * @returns {Promise<{buffer: Buffer, decrypted: boolean}>}
 */
export async function downloadAndDecrypt({
  media,
  aesKey = '',
  cdnBaseUrl = DEFAULT_CDN_BASE_URL,
  maxBytes = DEFAULT_MAX_MEDIA_BYTES,
  fetch: fetchImpl,
} = {}) {
  const url = buildDownloadUrl(media, cdnBaseUrl)
  if (typeof fetchImpl !== 'function') {
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'no fetch implementation available')
  }
  const ciphertext = await fetchCapped(fetchImpl, url, maxBytes)
  if (!aesKey) return { buffer: ciphertext, decrypted: false }

  const key = parseAesKey(aesKey)
  const plaintext = decryptAesEcb(ciphertext, key)
  if (plaintext.length > maxBytes) {
    throw new MediaError('MEDIA_TOO_LARGE', `decrypted media exceeds limit ${maxBytes}`)
  }
  return { buffer: plaintext, decrypted: true }
}

function pcmBytesToWav(pcm, sampleRate) {
  const pcmBytes = pcm.byteLength
  const totalSize = 44 + pcmBytes
  const buffer = Buffer.allocUnsafe(totalSize)
  let offset = 0

  buffer.write('RIFF', offset)
  offset += 4
  buffer.writeUInt32LE(totalSize - 8, offset)
  offset += 4
  buffer.write('WAVE', offset)
  offset += 4

  buffer.write('fmt ', offset)
  offset += 4
  buffer.writeUInt32LE(16, offset)
  offset += 4
  buffer.writeUInt16LE(1, offset)
  offset += 2
  buffer.writeUInt16LE(1, offset)
  offset += 2
  buffer.writeUInt32LE(sampleRate, offset)
  offset += 4
  buffer.writeUInt32LE(sampleRate * 2, offset)
  offset += 4
  buffer.writeUInt16LE(2, offset)
  offset += 2
  buffer.writeUInt16LE(16, offset)
  offset += 2

  buffer.write('data', offset)
  offset += 4
  buffer.writeUInt32LE(pcmBytes, offset)
  offset += 4

  Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(buffer, offset)
  return buffer
}

/**
 * Optional SILK → WAV transcode. `silk-wasm` is an optional runtime
 * dependency: when it is absent or decoding fails we keep the raw SILK file
 * (002 §4: voice out is experimental, inbound still degrades).
 */
export async function defaultTranscodeVoice(silkBuffer) {
  try {
    const module = await import('silk-wasm')
    const decode = module.decode ?? module.default?.decode
    if (typeof decode !== 'function') return null
    const result = await decode(silkBuffer, 24_000)
    const pcm = result?.data
    if (!pcm || typeof pcm.byteLength !== 'number' || pcm.byteLength === 0) return null
    return pcmBytesToWav(pcm, 24_000)
  } catch {
    return null
  }
}

async function persistAttachment(context) {
  const { item, buffer, decrypted, message, index, dir, transcodeVoice } = context
  const prefix = sanitizeSegment(
    message.id,
    `anon-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
  )
  const seq = index + 1
  let filename
  let mediaType
  let transcoded
  let data = buffer

  switch (item.kind) {
    case 'image': {
      filename = `${prefix}-${seq}-image${detectImageExtension(buffer) ?? '.bin'}`
      mediaType = mimeForPath(filename)
      break
    }
    case 'video': {
      filename = `${prefix}-${seq}-video${detectVideoExtension(buffer) ?? '.mp4'}`
      mediaType = mimeForPath(filename)
      break
    }
    case 'voice': {
      let wav = null
      try {
        wav = await transcodeVoice(buffer)
      } catch {
        wav = null
      }
      if (wav && (Buffer.isBuffer(wav) || wav instanceof Uint8Array) && wav.byteLength > 0) {
        data = Buffer.from(wav)
        filename = `${prefix}-${seq}-voice.wav`
        mediaType = 'audio/wav'
        transcoded = true
      } else {
        filename = `${prefix}-${seq}-voice.silk`
        mediaType = 'audio/silk'
        transcoded = false
      }
      break
    }
    case 'file':
    default: {
      const safeName = safeBasename(item.name, 'file.bin')
      filename = `${prefix}-${seq}-${safeName}`
      mediaType = mimeForPath(filename)
      break
    }
  }

  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = resolve(dir, filename)
  if (dirname(target) !== dir) {
    throw new MediaError('MEDIA_PATH_ESCAPE', 'attachment filename escapes the media directory')
  }
  await writeFile(target, data, { mode: 0o600 })

  const attachment = {
    kind: item.kind,
    itemType: item.itemType,
    path: target,
    mediaType,
    size: data.length,
    decrypted,
  }
  if (item.kind === 'file') attachment.name = safeBasename(item.name, 'file.bin')
  if (transcoded !== undefined) attachment.transcoded = transcoded
  return attachment
}

/**
 * Resolve every media item of a normalized message into a local file.
 * Never throws for media failures: the broken item becomes `{kind, error}` and
 * the rest of the message is returned intact.
 *
 * @param {object} message - result of normalizeMessage()
 * @param {object} [deps]
 * @param {string} [deps.dshHome]
 * @param {string} [deps.accountId]
 * @param {number} [deps.maxBytes]
 * @param {string} [deps.cdnBaseUrl]
 * @param {Function} [deps.fetch]
 * @param {Function} [deps.transcodeVoice]
 * @param {Function} [deps.log] - (level, message) => void; must not receive secrets
 * @param {Function} [deps.now]
 */
export async function resolveMediaItems(message, deps = {}) {
  if (!message || !Array.isArray(message.items)) {
    throw new TypeError('resolveMediaItems expects a normalized message with items[]')
  }

  const accountId = deps.accountId ?? message.accountId
  const maxBytes =
    Number.isFinite(deps.maxBytes) && deps.maxBytes > 0
      ? deps.maxBytes
      : DEFAULT_MAX_MEDIA_BYTES
  const cdnBaseUrl = deps.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const transcodeVoice = deps.transcodeVoice ?? defaultTranscodeVoice
  const now = typeof deps.now === 'function' ? deps.now : Date.now
  const log = (level, text) => {
    if (typeof deps.log === 'function') {
      try {
        deps.log(level, text)
      } catch {
        /* logging must never break inbound processing */
      }
    }
  }
  const dir = mediaDirFor({
    dshHome: deps.dshHome,
    accountId,
    timestamp: message.timestamp,
    now,
  })

  const resolvedItems = []
  for (let index = 0; index < message.items.length; index += 1) {
    const item = message.items[index]

    if (item.kind === 'text' || item.kind === 'unsupported') {
      resolvedItems.push(item)
      continue
    }

    if (item.kind === 'voice' && item.text) {
      resolvedItems.push({ ...item, media: undefined, transcribed: true })
      continue
    }

    if (!item.media) {
      resolvedItems.push({
        kind: item.kind,
        itemType: item.itemType,
        error: 'MEDIA_MISSING',
        ...(item.kind === 'file' ? { name: safeBasename(item.name, 'file.bin') } : {}),
      })
      continue
    }

    const aesKey = item.aesKey || item.media.aesKey
    if (!aesKey && item.kind !== 'image') {
      resolvedItems.push({
        kind: item.kind,
        itemType: item.itemType,
        error: 'MISSING_AES_KEY',
        ...(item.kind === 'file' ? { name: safeBasename(item.name, 'file.bin') } : {}),
      })
      continue
    }

    try {
      const { buffer, decrypted } = await downloadAndDecrypt({
        media: item.media,
        aesKey: aesKey || '',
        cdnBaseUrl,
        maxBytes,
        fetch: fetchImpl,
      })
      resolvedItems.push(
        await persistAttachment({
          item,
          buffer,
          decrypted,
          message,
          index,
          dir,
          transcodeVoice,
        }),
      )
    } catch (err) {
      const code = err instanceof MediaError ? err.code : 'MEDIA_WRITE_FAILED'
      log('warn', `inbound ${item.kind} degraded: ${code}`)
      resolvedItems.push({
        kind: item.kind,
        itemType: item.itemType,
        error: code,
        ...(item.kind === 'file' ? { name: safeBasename(item.name, 'file.bin') } : {}),
      })
    }
  }

  return {
    ...message,
    items: resolvedItems,
    attachments: resolvedItems.filter((item) => typeof item.path === 'string'),
    mediaErrors: resolvedItems.filter((item) => typeof item.error === 'string'),
  }
}
