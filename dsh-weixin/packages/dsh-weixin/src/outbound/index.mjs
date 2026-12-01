/**
 * Outbound sender public surface (issue #71).
 *
 * Every other dsh-weixin module sends through `createOutboundSender`; see
 * dsh-weixin/docs/009-outbound.md for the contract.
 */

export {
  DEFAULT_PLACEHOLDER_TEXT,
  OVERFLOW_TEXT,
  OutboundError,
  OutboundSender,
  SENTENCE_END,
  createOutboundSender,
} from './sender.mjs'

export { MAX_TEXT_CHARS, splitText, textLength } from './split.mjs'

export { DEFAULT_RATE_LIMITS, RateLimiter } from './rate-limit.mjs'

export {
  UNDELIVERED_REASONS,
  UndeliveredStore,
  createUndeliveredStore,
  defaultUndeliveredFile,
  resolveDshHome,
} from './undelivered.mjs'

export { DEFAULT_TYPING_KEEPALIVE_MS, TypingController, createTypingController } from './typing.mjs'

export { assertClock, createSystemClock } from './clock.mjs'

export {
  DEFAULT_CDN_BASE_URL,
  DEFAULT_MAX_MEDIA_BYTES,
  MediaError,
  createOutboundMedia,
  fileNameFromUrl,
  parseMediaUrl,
  uploadFile,
  uploadImage,
  uploadVideo,
} from './media.mjs'
