/**
 * iLink wire constants (issue #67).
 *
 * Ported from `@tencent-weixin/openclaw-weixin@2.4.10` `src/api/types.ts`
 * (Tencent, MIT — see LICENSE/NOTICE.md in this directory). Only the values
 * that cross the wire are kept here; camelCase aliases stay in the inbound
 * normalizer.
 */

/** Default iLink API base URL; a successful login may return another one. */
export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'

/** Default Weixin CDN base URL (002 §1). */
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

/** `bot_type` used for `get_bot_qrcode` by this channel build. */
export const DEFAULT_BOT_TYPE = '3'

/** `base_info.channel_version` default; callers should pass their own version. */
export const DEFAULT_CHANNEL_VERSION = '2.4.10'

/** `iLink-App-Id`, from the upstream package's `ilink_appid` field. */
export const DEFAULT_APP_ID = 'bot'

/** Default `base_info.bot_agent` (observability only, <=256 bytes). */
export const DEFAULT_BOT_AGENT = 'dsh-weixin/0.1.0'

/** Long-poll and request timeouts from 002 §2/§3/§5. */
export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
export const DEFAULT_API_TIMEOUT_MS = 15_000
export const DEFAULT_CONFIG_TIMEOUT_MS = 10_000
export const DEFAULT_TYPING_TIMEOUT_MS = 3_000

/** proto: WeixinMessage.message_type */
export const MessageType = Object.freeze({
  NONE: 0,
  USER: 1,
  BOT: 2,
})

/** proto: MessageItem.type */
export const MessageItemType = Object.freeze({
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
  TOOL_CALL_START: 11,
  TOOL_CALL_RESULT: 12,
})

/** Compatibility alias used by `src/inbound/parse.mjs` (issue #69). */
export const ItemType = MessageItemType

/** proto: WeixinMessage.message_state */
export const MessageState = Object.freeze({
  NEW: 0,
  GENERATING: 1,
  FINISH: 2,
})

/** proto: UploadMediaType (getuploadurl.media_type) */
export const UploadMediaType = Object.freeze({
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4,
})

/** typing status: 1 = typing, 2 = cancel (002 §5). */
export const TypingStatus = Object.freeze({
  TYPING: 1,
  CANCEL: 2,
})

/** item type -> getuploadurl.media_type for outbound media. */
export const MEDIA_TYPE_BY_ITEM_TYPE = Object.freeze({
  [MessageItemType.IMAGE]: UploadMediaType.IMAGE,
  [MessageItemType.VIDEO]: UploadMediaType.VIDEO,
  [MessageItemType.FILE]: UploadMediaType.FILE,
  [MessageItemType.VOICE]: UploadMediaType.VOICE,
})

/** All QR login statuses (002 §2). */
export const QR_STATUS = Object.freeze({
  WAIT: 'wait',
  SCANED: 'scaned',
  NEED_VERIFYCODE: 'need_verifycode',
  VERIFY_CODE_BLOCKED: 'verify_code_blocked',
  SCANED_BUT_REDIRECT: 'scaned_but_redirect',
  EXPIRED: 'expired',
  BINDED_REDIRECT: 'binded_redirect',
  CONFIRMED: 'confirmed',
})
