/**
 * Credential-safe logging helpers (design §4.5, §7).
 *
 * Every string that leaves the app for hilog passes through `redact`, which
 * removes the three secrets this shell handles: the dsh launch token, the dsh
 * session cookie and the pairing QR fragment. Nothing here logs a full URL
 * with a query token.
 */

import hilog from '@ohos.hilog'

/** hilog tag; keep it short and stable. */
export const LOG_TAG: string = 'dshHarmony'

const LOG_DOMAIN: number = 0x0000

/**
 * Remove token/cookie/fragment material from one string.
 * @param input - raw text.
 * @returns redacted text.
 */
export function redact(input: string): string {
  if (input.length === 0) {
    return input
  }
  let text: string = input
  text = text.replace(/([?&#;\s])token=([^\s&#"'<>]+)/gi, '$1token=***')
  text = text.replace(/#dsh-harmony-v[0-9]+=([^\s"'<>]+)/gi, '#dsh-harmony-v3=***')
  text = text.replace(/dsh-auth-[A-Za-z0-9_-]+=([^;\s"']*)/g, 'dsh-auth-***=***')
  text = text.replace(/\b(cookie|set-cookie|authorization)\s*[:=]\s*[^\r\n]+/gi, '$1: ***')
  text = text.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'bearer ***')
  return text
}

/** Structured logger façade over hilog. */
export class Logger {
  static debug(message: string): void {
    hilog.debug(LOG_DOMAIN, LOG_TAG, '%{public}s', redact(message))
  }

  static info(message: string): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', redact(message))
  }

  static warn(message: string): void {
    hilog.warn(LOG_DOMAIN, LOG_TAG, '%{public}s', redact(message))
  }

  static error(message: string): void {
    hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', redact(message))
  }
}
