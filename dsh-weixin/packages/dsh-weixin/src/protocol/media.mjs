/**
 * Outbound media upload + SILK→WAV transcode (issue #67, 002 §4.2).
 *
 * Upload pipeline:
 *   read buffer → md5 + padded size + filekey/aeskey → api.getUploadUrl
 *   → AES-128-ECB encrypt → POST to CDN → x-encrypted-param
 *   → build the sendmessage item (base64(hex key), encrypt_type 1).
 *
 * `buildMediaItem` is what outbound media (#72) feeds to the sender's
 * `sendMedia`; this module does not send messages itself.
 */

import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import {
  DEFAULT_CDN_BASE_URL,
  MediaError,
  aesEcbPaddedSize,
  uploadBufferToCdn,
} from './cdn.mjs'
import {
  MEDIA_TYPE_BY_ITEM_TYPE,
  MessageItemType,
  UploadMediaType,
} from './constants.mjs'

const SILK_SAMPLE_RATE = 24_000

function resolveMediaType({ mediaType, itemType }) {
  if (
    Number.isSafeInteger(mediaType) &&
    Object.values(UploadMediaType).includes(mediaType)
  ) {
    return mediaType
  }
  if (Number.isSafeInteger(itemType) && MEDIA_TYPE_BY_ITEM_TYPE[itemType] !== undefined) {
    return MEDIA_TYPE_BY_ITEM_TYPE[itemType]
  }
  throw new MediaError(
    'UNSUPPORTED_MEDIA_TYPE',
    'mediaType (1..4) or a supported itemType is required',
  )
}

function safeFileName(value, fallback = 'file.bin') {
  const base = String(value ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
  return base === '' || base === '.' || base === '..' ? fallback : base
}

/** Compute md5/size/key material for one plaintext buffer. */
export function prepareUpload(plaintext, options = {}) {
  if (!Buffer.isBuffer(plaintext)) {
    throw new MediaError('CDN_UPLOAD_INVALID', 'prepareUpload requires a Buffer')
  }
  const random = typeof options.randomBytes === 'function' ? options.randomBytes : randomBytes
  const rawsize = plaintext.length
  const rawfilemd5 = createHash('md5').update(plaintext).digest('hex')
  const filesize = aesEcbPaddedSize(rawsize)
  const filekey = random(16).toString('hex')
  const aeskey = random(16)
  return {
    filekey,
    aeskey,
    aeskeyHex: aeskey.toString('hex'),
    rawsize,
    rawfilemd5,
    filesize,
  }
}

/**
 * Upload one local file/buffer to the Weixin CDN.
 *
 * @param {object} options
 * @param {object} options.api - createIlinkApi() result
 * @param {object|string} [options.account]
 * @param {string} [options.filePath]
 * @param {Buffer|Uint8Array} [options.buffer]
 * @param {string} [options.fileName] - used later by buildMediaItem for files
 * @param {string} options.toUserId
 * @param {number} [options.mediaType] - UploadMediaType
 * @param {number} [options.itemType] - MessageItemType (alternative to mediaType)
 * @param {string} [options.cdnBaseUrl]
 * @param {Function} [options.fetch]
 * @param {Function} [options.logger]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{filekey: string, downloadEncryptedQueryParam: string, aeskey: string,
 *   fileSize: number, fileSizeCiphertext: number, mediaType: number}>}
 */
export async function uploadMedia(options = {}) {
  const api = options.api
  if (!api || typeof api.getUploadUrl !== 'function') {
    throw new MediaError('CDN_UPLOAD_INVALID', 'uploadMedia requires api.getUploadUrl')
  }
  if (typeof options.toUserId !== 'string' || options.toUserId === '') {
    throw new MediaError('CDN_UPLOAD_INVALID', 'uploadMedia requires toUserId')
  }
  const mediaType = resolveMediaType(options)

  let plaintext
  if (options.buffer !== undefined) {
    plaintext = Buffer.isBuffer(options.buffer) ? options.buffer : Buffer.from(options.buffer)
  } else if (typeof options.filePath === 'string' && options.filePath !== '') {
    try {
      plaintext = await readFile(options.filePath)
    } catch (error) {
      throw new MediaError('MEDIA_READ_FAILED', 'failed to read media file', { cause: error })
    }
  } else {
    throw new MediaError('CDN_UPLOAD_INVALID', 'uploadMedia requires buffer or filePath')
  }

  const prepared = prepareUpload(plaintext, options)
  const uploadResponse = await api.getUploadUrl({
    account: options.account,
    filekey: prepared.filekey,
    media_type: mediaType,
    to_user_id: options.toUserId,
    rawsize: prepared.rawsize,
    rawfilemd5: prepared.rawfilemd5,
    filesize: prepared.filesize,
    no_need_thumb: true,
    aeskey: prepared.aeskeyHex,
  })

  const uploadFullUrl =
    typeof uploadResponse.upload_full_url === 'string'
      ? uploadResponse.upload_full_url.trim()
      : ''
  const uploadParam =
    typeof uploadResponse.upload_param === 'string' ? uploadResponse.upload_param : ''
  if (uploadFullUrl === '' && uploadParam === '') {
    throw new MediaError(
      'CDN_UPLOAD_MISSING_URL',
      'getUploadUrl returned neither upload_full_url nor upload_param',
    )
  }

  const { downloadParam } = await uploadBufferToCdn({
    buffer: plaintext,
    uploadFullUrl: uploadFullUrl || undefined,
    uploadParam,
    filekey: prepared.filekey,
    cdnBaseUrl: options.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL,
    aeskey: prepared.aeskey,
    fetch: options.fetch,
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
    sleep: options.sleep,
    signal: options.signal,
    logger: options.logger,
    label: 'uploadMedia',
  })

  return {
    filekey: prepared.filekey,
    downloadEncryptedQueryParam: downloadParam,
    aeskey: prepared.aeskeyHex,
    fileSize: prepared.rawsize,
    fileSizeCiphertext: prepared.filesize,
    mediaType,
  }
}

/**
 * Build the iLink `item_list[]` entry for an uploaded media file.
 *
 * Important: `aes_key` is `base64(<32-char hex string>)`, not
 * `base64(16 raw bytes)` (002 §4.2); `mid_size` / `video_size` use the padded
 * ciphertext size while `file_item.len` uses the plaintext size.
 */
export function buildMediaItem({ itemType, upload, fileName } = {}) {
  if (!upload || typeof upload !== 'object') {
    throw new MediaError('CDN_UPLOAD_INVALID', 'buildMediaItem requires an upload result')
  }
  const queryParam = String(upload.downloadEncryptedQueryParam ?? '')
  const aeskeyHex = String(upload.aeskey ?? '')
  if (queryParam === '' || !/^[0-9a-fA-F]{32}$/.test(aeskeyHex)) {
    throw new MediaError('CDN_UPLOAD_INVALID', 'upload result is missing CDN parameters')
  }
  const media = {
    encrypt_query_param: queryParam,
    // base64 of the 32-char hex string, per the official implementation.
    aes_key: Buffer.from(aeskeyHex, 'utf8').toString('base64'),
    encrypt_type: 1,
  }

  switch (itemType) {
    case MessageItemType.IMAGE:
      return {
        type: MessageItemType.IMAGE,
        image_item: { media, mid_size: upload.fileSizeCiphertext },
      }
    case MessageItemType.VIDEO:
      return {
        type: MessageItemType.VIDEO,
        video_item: { media, video_size: upload.fileSizeCiphertext },
      }
    case MessageItemType.FILE:
      return {
        type: MessageItemType.FILE,
        file_item: {
          media,
          file_name: safeFileName(fileName),
          len: String(upload.fileSize),
        },
      }
    case MessageItemType.VOICE:
      return {
        type: MessageItemType.VOICE,
        voice_item: { media, encode_type: 6 },
      }
    default:
      throw new MediaError(
        'UNSUPPORTED_MEDIA_TYPE',
        `cannot build a media item for type ${String(itemType)}`,
      )
  }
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
 * Optional SILK → WAV transcode. `silk-wasm` is an optional runtime dependency:
 * when it is absent or decoding fails we keep the raw SILK file (002 §4).
 */
export async function silkToWav(silkBuffer) {
  try {
    const module = await import('silk-wasm')
    const decode = module.decode ?? module.default?.decode
    if (typeof decode !== 'function') return null
    const result = await decode(silkBuffer, SILK_SAMPLE_RATE)
    const pcm = result?.data
    if (!pcm || typeof pcm.byteLength !== 'number' || pcm.byteLength === 0) return null
    return pcmBytesToWav(pcm, SILK_SAMPLE_RATE)
  } catch {
    return null
  }
}

/** Compatibility alias used by `src/inbound/media.mjs` (#69). */
export async function defaultTranscodeVoice(silkBuffer) {
  return silkToWav(silkBuffer)
}
