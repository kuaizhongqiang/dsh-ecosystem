/**
 * Inbound normalization + media resolution + dedupe + cursor pipeline.
 * Public surface used by the dsh-weixin host (issue 02) and session bridge
 * (issue 04); see dsh-weixin/docs/005-inbound.md for the contract.
 */

export {
  ItemType,
  MessageType,
  ITEM_LABELS,
  isUserMessage,
  messageKey,
  normalizeMessage,
  parseItem,
  readCdnMedia,
} from './parse.mjs'

export {
  DEFAULT_CDN_BASE_URL,
  DEFAULT_MAX_MEDIA_BYTES,
  MediaError,
  buildDownloadUrl,
  decryptAesEcb,
  defaultTranscodeVoice,
  detectImageExtension,
  detectVideoExtension,
  downloadAndDecrypt,
  encryptAesEcb,
  fetchCapped,
  mediaDate,
  mediaDirFor,
  parseAesKey,
  resolveDshHome,
  resolveMediaItems,
  safeBasename,
  sanitizeSegment,
} from './media.mjs'

export { DEFAULT_MAX_DEDUPE_ENTRIES, createDedupeStore } from './dedupe.mjs'

export { InboundDeliveryError, processUpdates } from './pipeline.mjs'
