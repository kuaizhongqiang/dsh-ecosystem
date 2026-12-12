/**
 * Redacting logger for the Harmony plugin.
 *
 * Everything written by this plugin, and every error surfaced to the tool
 * layer or the CLI, passes through {@link redactText}. The rules cover the
 * three secrets this project touches: a dsh launch token (in a `?token=` query
 * or as a key/value), a dsh session cookie (`dsh-auth-*` / `Cookie` header),
 * and the pairing QR payload (`#dsh-harmony-v3=` / full `QR_URL` lines). None
 * of them may reach a log file, a tool result or an issue.
 */

import { mkdir, appendFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const REDACTED = '***'

export const LOG_LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
})

const SECRET_KEYS = new Set([
  'token',
  'launchtoken',
  'launch_token',
  'cookie',
  'set-cookie',
  'authorization',
  'qrcode',
  'qr',
  'qrurl',
  'qr_url',
  'secret',
  'apikey',
  'api_key',
  'password',
  'credential',
  'credentials',
  'fragment',
])

function asText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message
  try {
    return String(value)
  } catch {
    return '[unprintable]'
  }
}

/**
 * Redact every credential shape this plugin can produce. Idempotent.
 * @param {unknown} value
 * @returns {string}
 */
export function redactText(value) {
  let text = asText(value)
  if (text === '') return text

  // PEM blocks first: they can span lines and contain arbitrary characters.
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '-----BEGIN PRIVATE KEY-----' + REDACTED + '-----END PRIVATE KEY-----',
  )

  // `?token=…`, `&token=…`, `#…token=…`.
  text = text.replace(/([?&#;\s])token=([^\s&#"'<>]+)/gi, `$1token=${REDACTED}`)

  // The pairing fragment carries slotId + plugin public key; keep the marker.
  text = text.replace(/#dsh-harmony-v(\d+)=([^\s"'<>]+)/gi, `#dsh-harmony-v$1=${REDACTED}`)

  // dsh session cookies: named by the authority hash, value is a signed token.
  text = text.replace(/\bdsh-auth-[A-Za-z0-9_-]+=([^;\s"']*)/g, (match) => {
    const name = match.slice(0, match.indexOf('='))
    return `${name}=${REDACTED}`
  })

  // Header-style secrets (`Cookie: …`, `Set-Cookie: …`, `Authorization: …`).
  text = text.replace(
    /\b(cookie|set-cookie|authorization)\s*[:=]\s*[^\r\n]+/gi,
    (match, key) => `${key}: ${REDACTED}`,
  )

  // Key/value secrets (`token: "…"`, `launch token = …`, `secret: …`).
  text = text.replace(
    /\b(launch[\s_-]?token|cookie|authorization|secret|api[\s_-]?key|password|qr[\s_-]?url)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;'"}\]]+)/gi,
    (match, key, separator, secret) => {
      if (secret.includes(REDACTED)) return match
      return `${key}${separator}${REDACTED}`
    },
  )

  text = text.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, `bearer ${REDACTED}`)
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, `sk-${REDACTED}`)
  return text
}

function redactMeta(meta) {
  if (meta === null || meta === undefined) return meta
  if (typeof meta !== 'object') return redactText(meta)
  if (Array.isArray(meta)) return meta.map(redactMeta)
  const out = {}
  for (const [key, value] of Object.entries(meta)) {
    if (SECRET_KEYS.has(key.toLowerCase())) {
      out[key] = REDACTED
    } else if (value !== null && typeof value === 'object') {
      out[key] = redactMeta(value)
    } else {
      out[key] = typeof value === 'string' ? redactText(value) : value
    }
  }
  return out
}

/**
 * Build the plugin logger.
 *
 * @param {object} [options]
 * @param {keyof typeof LOG_LEVELS} [options.level]
 * @param {string|null} [options.file] append JSONL here when given
 * @param {(level: string, message: string, meta?: object) => void} [options.onRecord]
 * @param {string} [options.dshHome] base directory for the default log file
 * @returns {((level: string, message: string, meta?: object) => void) & { setLevel(level: string): void, flush(): Promise<void> }}
 */
export function createLogger(options = {}) {
  let level = LOG_LEVELS[options.level] ?? LOG_LEVELS.info
  const sink =
    options.file === null
      ? null
      : (options.file ?? (options.dshHome === undefined ? null : join(options.dshHome, 'harmony', 'harmony.log')))
  const onRecord = typeof options.onRecord === 'function' ? options.onRecord : null
  let chain = Promise.resolve()

  const log = (recordLevel, message, meta) => {
    const numeric = LOG_LEVELS[recordLevel] ?? LOG_LEVELS.info
    if (numeric < level) return
    const record = {
      at: new Date().toISOString(),
      level: recordLevel,
      msg: redactText(message),
      ...(meta === undefined ? {} : { meta: redactMeta(meta) }),
    }
    if (onRecord !== null) {
      try {
        onRecord(recordLevel, record.msg, record.meta)
      } catch {
        // A broken sink must not break the plugin.
      }
    }
    if (sink !== null) {
      chain = chain
        .then(async () => {
          await mkdir(dirname(sink), { recursive: true, mode: 0o700 })
          await appendFile(sink, `${JSON.stringify(record)}\n`, 'utf8')
        })
        .catch(() => {})
    }
  }
  log.setLevel = (next) => {
    level = LOG_LEVELS[next] ?? level
  }
  log.flush = () => chain
  return log
}
