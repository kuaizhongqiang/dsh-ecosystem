/**
 * Outbound media upload for dsh-weixin (issue #72, 002-ilink-protocol §4.2).
 *
 * Pipeline for one local file / URL / in-memory buffer:
 *   read plaintext → md5 + filesize → filekey/aeskey → `getuploadurl`
 *   → AES-128-ECB encrypt → POST ciphertext to the CDN
 *   → read `x-encrypted-param` → build the iLink item.
 *
 * The three `upload*` functions return an iLink `item_list[]` entry that can be
 * handed directly to `OutboundSender.sendMedia(peer, item)` (#71). They never
 * call `sendmessage` themselves, and they never touch rate limiting,
 * `context_token` or the undelivered queue — that is the sender's job.
 *
 * Item shape (002 §4.2). `media.aes_key` is `base64(<32-char hex string>)`,
 * never `base64(<16 raw key bytes>)`:
 *
 *   image → { type: 2, image_item: { media, mid_size: filesize } }
 *   video → { type: 5, video_item: { media, video_size: filesize } }
 *   file  → { type: 4, file_item: { media, file_name, len: String(rawsize) } }
 *
 * `mid_size` / `video_size` are the padded ciphertext size, `file_item.len` is
 * the plaintext size. `media.encrypt_query_param` is the CDN download param.
 *
 * The AES/CDN/upload primitives are #67's single implementation in
 * `src/protocol/`; this module only adds source loading, size capping, the
 * file-name rule and the per-kind item wrapper.
 */

import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'

import {
  DEFAULT_CDN_BASE_URL,
  DEFAULT_MAX_MEDIA_BYTES,
  MediaError,
  fetchCapped,
} from '../protocol/cdn.mjs'
import { buildMediaItem, uploadMedia } from '../protocol/media.mjs'
import { MessageItemType } from '../protocol/constants.mjs'

export { DEFAULT_CDN_BASE_URL, DEFAULT_MAX_MEDIA_BYTES, MediaError }

const DEFAULT_FILE_NAME = 'media.bin'

function asMediaError(error, code, message) {
  if (error instanceof MediaError) return error
  return new MediaError(code, message, { cause: error })
}

function validName(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  }
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value))
  throw new MediaError(
    'MEDIA_SOURCE_INVALID',
    'buffer must be a Buffer, Uint8Array or ArrayBuffer',
  )
}

function normalizeMaxBytes(value) {
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_MEDIA_BYTES
}

function assertWithinLimit(size, maxBytes) {
  if (size > maxBytes) {
    throw new MediaError(
      'MEDIA_TOO_LARGE',
      `media size ${size} bytes exceeds limit ${maxBytes} bytes`,
    )
  }
}

/** Parse and validate an http(s) media URL; credentials are rejected. */
export function parseMediaUrl(value) {
  let url
  try {
    url = new URL(String(value))
  } catch (error) {
    throw new MediaError('MEDIA_URL_INVALID', 'media URL is not a valid URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new MediaError(
      'MEDIA_URL_INVALID',
      `media URL protocol ${url.protocol} is not allowed`,
    )
  }
  if (url.username !== '' || url.password !== '') {
    throw new MediaError('MEDIA_URL_INVALID', 'media URL must not carry credentials')
  }
  return url
}

/** Best-effort basename for a URL; `buildMediaItem` sanitises it further. */
export function fileNameFromUrl(url) {
  try {
    const pathname = new URL(String(url)).pathname
    const name = decodeURIComponent(pathname.slice(pathname.lastIndexOf('/') + 1))
    return validName(name) ?? DEFAULT_FILE_NAME
  } catch {
    return DEFAULT_FILE_NAME
  }
}

function selectSource(options) {
  const hasBuffer = options.buffer !== undefined && options.buffer !== null
  const pathValue = validName(options.path) ?? validName(options.filePath)
  const urlValue = validName(options.url)
  const count = Number(hasBuffer) + Number(pathValue !== null) + Number(urlValue !== null)
  if (count !== 1) {
    throw new MediaError(
      'MEDIA_SOURCE_INVALID',
      'provide exactly one media source: buffer, path/filePath, or url',
    )
  }
  if (hasBuffer) return { kind: 'buffer' }
  if (pathValue !== null) return { kind: 'path', value: pathValue }
  return { kind: 'url', value: urlValue }
}

function explicitFileName(options) {
  return validName(options.fileName)
}

/**
 * Load one media source, enforcing the size cap before the network/disk read
 * where possible. Returns plaintext plus the file name used by `file_item`.
 */
async function loadMedia(options, maxBytes) {
  const source = selectSource(options)
  const fileName = explicitFileName(options)

  if (source.kind === 'buffer') {
    const buffer = toBuffer(options.buffer)
    assertWithinLimit(buffer.length, maxBytes)
    return { buffer, fileName: fileName ?? DEFAULT_FILE_NAME }
  }

  if (source.kind === 'path') {
    let info
    try {
      info = await stat(source.value)
    } catch (error) {
      throw new MediaError('MEDIA_NOT_FOUND', 'media file does not exist', { cause: error })
    }
    if (!info.isFile()) {
      throw new MediaError('MEDIA_NOT_A_FILE', 'media path is not a regular file')
    }
    assertWithinLimit(info.size, maxBytes)
    let buffer
    try {
      buffer = await readFile(source.value)
    } catch (error) {
      throw new MediaError('MEDIA_READ_FAILED', 'failed to read media file', { cause: error })
    }
    assertWithinLimit(buffer.length, maxBytes)
    return { buffer, fileName: fileName ?? basename(source.value) }
  }

  const url = parseMediaUrl(source.value)
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new MediaError('MEDIA_FETCH_UNAVAILABLE', 'no fetch implementation available')
  }
  let buffer
  try {
    buffer = await fetchCapped(fetchImpl, url.href, maxBytes)
  } catch (error) {
    throw asMediaError(error, 'MEDIA_DOWNLOAD_FAILED', 'media download failed')
  }
  assertWithinLimit(buffer.length, maxBytes)
  return { buffer, fileName: fileName ?? fileNameFromUrl(url) }
}

/**
 * Shared upload path for one kind.
 *
 * @param {object} options
 * @param {object} options.api - #67 `createIlinkApi()` result (`getUploadUrl`).
 * @param {string} options.toUserId - recipient, required by `getuploadurl`.
 * @param {object|string} [options.account] - protocol account descriptor.
 * @param {Buffer|Uint8Array|ArrayBuffer} [options.buffer] - in-memory plaintext.
 * @param {string} [options.path] - local file path (alias: `filePath`).
 * @param {string} [options.url] - http(s) URL to download first.
 * @param {string} [options.fileName] - `file_item.file_name`; defaults to basename.
 * @param {number} [options.maxBytes] - default 25 MiB.
 * @param {string} [options.cdnBaseUrl] - default from 002 §1.
 * @param {Function} [options.fetch] - injected for tests/offline.
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.logger] - `(level, message, meta)`.
 * @param {Function} [options.randomBytes] - test seam for filekey/aeskey.
 * @returns {Promise<object>} ready-to-send iLink item.
 */
async function uploadKind(options, itemType) {
  const api = options.api
  if (!api || typeof api.getUploadUrl !== 'function') {
    throw new TypeError('upload media requires api.getUploadUrl()')
  }
  if (typeof options.toUserId !== 'string' || options.toUserId === '') {
    throw new TypeError('upload media requires toUserId')
  }
  const maxBytes = normalizeMaxBytes(options.maxBytes)
  const { buffer, fileName } = await loadMedia(options, maxBytes)

  const upload = await uploadMedia({
    api,
    account: options.account,
    toUserId: options.toUserId,
    buffer,
    fileName,
    itemType,
    cdnBaseUrl: options.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL,
    fetch: options.fetch,
    logger: options.logger,
    signal: options.signal,
    randomBytes: options.randomBytes,
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
    sleep: options.sleep,
  })

  return buildMediaItem({ itemType, upload, fileName })
}

/**
 * Upload a still image and return a type-2 item for `sendMedia`.
 * Accepts a local path, an http(s) URL, or a buffer.
 */
export function uploadImage(options = {}) {
  return uploadKind(options, MessageItemType.IMAGE)
}

/**
 * Upload a video and return a type-5 item for `sendMedia`.
 * Accepts a local path, an http(s) URL, or a buffer.
 */
export function uploadVideo(options = {}) {
  return uploadKind(options, MessageItemType.VIDEO)
}

/**
 * Upload a file attachment and return a type-4 item for `sendMedia`.
 * `file_item.file_name` defaults to the basename of `path` (or the URL path);
 * `file_item.len` is the plaintext size.
 */
export function uploadFile(options = {}) {
  return uploadKind(options, MessageItemType.FILE)
}

/**
 * Bind shared transport defaults (`api`, `account`, `cdnBaseUrl`, `fetch`,
 * `maxBytes`, `logger`) once; each method still accepts per-call overrides.
 */
export function createOutboundMedia(defaults = {}) {
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) {
    throw new TypeError('createOutboundMedia requires an options object')
  }
  const withDefaults = (options) => ({ ...defaults, ...options })
  return {
    uploadImage: (options = {}) => uploadImage(withDefaults(options)),
    uploadVideo: (options = {}) => uploadVideo(withDefaults(options)),
    uploadFile: (options = {}) => uploadFile(withDefaults(options)),
  }
}
