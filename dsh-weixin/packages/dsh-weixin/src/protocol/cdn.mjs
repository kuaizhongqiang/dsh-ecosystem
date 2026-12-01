/**
 * iLink CDN primitives: AES-128-ECB, aesKey parsing and upload/download
 * (issue #67, 002 §4.2).
 *
 * This is the single AES/CDN implementation in dsh-weixin: `src/inbound/media.mjs`
 * imports and re-exports it instead of keeping its own copy (issue #67 补充口径).
 * Tests are offline; `fetch` is always injected.
 */

import { createCipheriv, createDecipheriv } from 'node:crypto'

import { DEFAULT_CDN_BASE_URL } from './constants.mjs'

export { DEFAULT_CDN_BASE_URL }

/** Inbound media cap from 002 §4.2. */
export const DEFAULT_MAX_MEDIA_BYTES = 25 * 1024 * 1024
const UPLOAD_MAX_RETRIES = 3

/** Errors carry a stable code so callers can degrade by category. */
export class MediaError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{cause?: unknown}} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'MediaError'
    this.code = code
  }
}

/** AES-128-ECB ciphertext size after PKCS7 padding. */
export function aesEcbPaddedSize(plaintextSize) {
  const size = Number.isFinite(plaintextSize) && plaintextSize >= 0 ? plaintextSize : 0
  return Math.ceil((size + 1) / 16) * 16
}

/**
 * Parse the aes_key encodings seen in the wild:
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
  } catch (error) {
    throw new MediaError('DECRYPT_FAILED', 'AES-128-ECB decryption failed', { cause: error })
  }
}

/** AES-128-ECB encrypt (PKCS7 padding is Node's default). */
export function encryptAesEcb(plaintext, key) {
  if (!Buffer.isBuffer(key) || key.length !== 16) {
    throw new MediaError('INVALID_AES_KEY', 'AES-128 key must be 16 bytes')
  }
  try {
    const cipher = createCipheriv('aes-128-ecb', key, null)
    return Buffer.concat([cipher.update(plaintext), cipher.final()])
  } catch (error) {
    throw new MediaError('ENCRYPT_FAILED', 'AES-128-ECB encryption failed', { cause: error })
  }
}

function assertCdnUrl(rawUrl, label, code = 'CDN_URL_INVALID') {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch (error) {
    throw new MediaError(code, `${label} is not a valid URL`, { cause: error })
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new MediaError(code, `${label} protocol ${parsed.protocol} is not allowed`)
  }
  if (parsed.username || parsed.password) {
    throw new MediaError(code, `${label} must not carry credentials`)
  }
  return parsed.href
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
  return assertCdnUrl(rawUrl, 'media URL', 'MEDIA_DOWNLOAD_FAILED')
}

/** Build a CDN upload URL from upload_param + filekey (002 §4). */
export function buildUploadUrl({ cdnBaseUrl = DEFAULT_CDN_BASE_URL, uploadParam, filekey }) {
  const url = `${String(cdnBaseUrl).replace(/\/+$/, '')}/upload?encrypted_query_param=${encodeURIComponent(
    uploadParam,
  )}&filekey=${encodeURIComponent(filekey)}`
  return assertCdnUrl(url, 'upload URL')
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
  } catch (error) {
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'media download request failed', {
      cause: error,
    })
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
    } catch (error) {
      throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'media body read failed', { cause: error })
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
  } catch (error) {
    if (error instanceof MediaError) throw error
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'media body read failed', { cause: error })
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

function mediaNameFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl)
    return `${url.origin}${url.pathname}`
  } catch {
    return 'cdn'
  }
}

/**
 * Encrypt and upload one buffer to the Weixin CDN.
 *
 * `upload_full_url` wins over `upload_param` (002 §4.2). 4xx fails
 * immediately; 5xx/network errors retry up to `maxRetries`. Success requires
 * HTTP 200 and the `x-encrypted-param` response header.
 *
 * @returns {Promise<{downloadParam: string, ciphertextSize: number}>}
 */
export async function uploadBufferToCdn({
  buffer,
  uploadFullUrl,
  uploadParam,
  filekey,
  cdnBaseUrl = DEFAULT_CDN_BASE_URL,
  aeskey,
  fetch: fetchImpl = globalThis.fetch,
  maxRetries = UPLOAD_MAX_RETRIES,
  retryDelayMs = 500,
  sleep,
  signal,
  logger,
  label = 'cdnUpload',
} = {}) {
  if (!Buffer.isBuffer(buffer)) {
    throw new MediaError('CDN_UPLOAD_INVALID', 'upload buffer must be a Buffer')
  }
  if (!Buffer.isBuffer(aeskey) || aeskey.length !== 16) {
    throw new MediaError('INVALID_AES_KEY', 'upload aes key must be 16 bytes')
  }
  if (typeof fetchImpl !== 'function') {
    throw new MediaError('CDN_UPLOAD_FAILED', 'no fetch implementation available')
  }
  const ciphertext = encryptAesEcb(buffer, aeskey)
  const trimmedFull = String(uploadFullUrl ?? '').trim()
  let url
  if (trimmedFull) {
    url = assertCdnUrl(trimmedFull, 'upload URL')
  } else if (typeof uploadParam === 'string' && uploadParam !== '') {
    url = buildUploadUrl({ cdnBaseUrl, uploadParam, filekey })
  } else {
    throw new MediaError(
      'CDN_UPLOAD_MISSING_URL',
      'getUploadUrl returned neither upload_full_url nor upload_param',
    )
  }

  const retries = Number.isSafeInteger(maxRetries) && maxRetries > 0 ? maxRetries : UPLOAD_MAX_RETRIES
  const wait = typeof sleep === 'function'
    ? sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
  let lastError = null

  const log = (level, message, meta) => {
    if (typeof logger !== 'function') return
    try {
      logger(level, message, meta)
    } catch {
      /* logging must never break an upload */
    }
  }

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    if (signal?.aborted) {
      throw new MediaError('CDN_UPLOAD_ABORTED', 'CDN upload aborted')
    }
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(ciphertext),
        ...(signal ? { signal } : {}),
      })
      if (response.status >= 400 && response.status < 500) {
        const detail = response.headers?.get?.('x-error-message') ?? `HTTP ${response.status}`
        throw new MediaError(
          'CDN_UPLOAD_CLIENT_ERROR',
          `CDN upload client error ${response.status}: ${String(detail).slice(0, 200)}`,
        )
      }
      if (response.status !== 200) {
        const detail = response.headers?.get?.('x-error-message') ?? `HTTP ${response.status}`
        throw new MediaError(
          'CDN_UPLOAD_SERVER_ERROR',
          `CDN upload server error ${response.status}: ${String(detail).slice(0, 200)}`,
        )
      }
      const downloadParam = response.headers?.get?.('x-encrypted-param')
      if (typeof downloadParam !== 'string' || downloadParam === '') {
        throw new MediaError(
          'CDN_UPLOAD_MISSING_PARAM',
          'CDN upload response is missing x-encrypted-param',
        )
      }
      log('debug', `${label} uploaded`, {
        status: response.status,
        attempt,
        ciphertextSize: ciphertext.length,
        host: mediaNameFromUrl(url),
      })
      return { downloadParam, ciphertextSize: ciphertext.length }
    } catch (error) {
      lastError = error
      if (error instanceof MediaError && error.code === 'CDN_UPLOAD_CLIENT_ERROR') throw error
      if (attempt >= retries) break
      log('warn', `${label} retrying`, { attempt, code: error?.code ?? 'ERROR' })
      await wait(retryDelayMs * 2 ** (attempt - 1))
    }
  }

  if (lastError instanceof MediaError) throw lastError
  throw new MediaError(
    'CDN_UPLOAD_FAILED',
    `CDN upload failed after ${retries} attempts`,
    { cause: lastError },
  )
}
