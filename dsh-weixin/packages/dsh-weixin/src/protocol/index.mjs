/**
 * Public surface of the iLink protocol layer (issue #67).
 * See `dsh-weixin/docs/002-ilink-protocol.md` §9 for the contract.
 */

export {
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_CDN_BASE_URL,
  DEFAULT_BOT_TYPE,
  DEFAULT_CHANNEL_VERSION,
  DEFAULT_APP_ID,
  DEFAULT_BOT_AGENT,
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  DEFAULT_API_TIMEOUT_MS,
  DEFAULT_CONFIG_TIMEOUT_MS,
  DEFAULT_TYPING_TIMEOUT_MS,
  MessageType,
  MessageItemType,
  ItemType,
  MessageState,
  UploadMediaType,
  TypingStatus,
  MEDIA_TYPE_BY_ITEM_TYPE,
  QR_STATUS,
} from './constants.mjs'

export {
  IlinkError,
  IlinkErrorCode,
  STALE_TOKEN_ERRCODE,
  AUTH_FAILED_ERRCODE,
  errorCodeForRet,
  mapRetError,
  assertIlinkResponse,
  mapHttpStatus,
  mapFetchError,
  isStaleTokenError,
} from './errors.mjs'

export {
  encodeClientVersion,
  randomWechatUin,
  sanitizeBotAgent,
  buildBaseInfo,
  buildCommonHeaders,
  buildHeaders,
} from './headers.mjs'

export { requestJson, parseWeixinApiJson } from './http.mjs'

export { createIlinkApi } from './api.mjs'

export {
  DEFAULT_QR_TTL_MS,
  MAX_QR_REFRESH,
  QrLogin,
  createQrLogin,
  requestQrCode,
  getQrCodeStatus,
} from './auth.mjs'

export {
  DEFAULT_MAX_MEDIA_BYTES,
  MediaError,
  aesEcbPaddedSize,
  parseAesKey,
  decryptAesEcb,
  encryptAesEcb,
  buildDownloadUrl,
  buildUploadUrl,
  fetchCapped,
  downloadAndDecrypt,
  uploadBufferToCdn,
} from './cdn.mjs'

export {
  prepareUpload,
  uploadMedia,
  buildMediaItem,
  silkToWav,
  defaultTranscodeVoice,
} from './media.mjs'

export { MAX_TEXT_CHARS, splitText, textLength } from './text.mjs'
