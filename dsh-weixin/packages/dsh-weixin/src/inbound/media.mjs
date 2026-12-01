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

import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'

import {
  DEFAULT_CDN_BASE_URL,
  DEFAULT_MAX_MEDIA_BYTES,
  MediaError,
  buildDownloadUrl,
  decryptAesEcb,
  downloadAndDecrypt,
  encryptAesEcb,
  fetchCapped,
  parseAesKey,
} from '../protocol/cdn.mjs'
import { defaultTranscodeVoice } from '../protocol/media.mjs'

// The AES/CDN primitives live in the protocol layer (issue #67); re-export them
// so existing inbound imports keep working without a second implementation.
export {
  DEFAULT_CDN_BASE_URL,
  DEFAULT_MAX_MEDIA_BYTES,
  MediaError,
  buildDownloadUrl,
  decryptAesEcb,
  downloadAndDecrypt,
  encryptAesEcb,
  fetchCapped,
  parseAesKey,
} from '../protocol/cdn.mjs'
export { defaultTranscodeVoice } from '../protocol/media.mjs'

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
