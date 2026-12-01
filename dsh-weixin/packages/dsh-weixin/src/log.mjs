/**
 * Redacting logger for dsh-weixin (issue #68, docs/003-security.md §5).
 *
 * Every log line and every error object passes through the same redactor
 * before it reaches the JSONL sink. The rules mirror the assets listed in
 * 003 §1/§5: bot tokens, `Authorization` headers, `X-WECHAT-UIN`, QR login
 * material, bearer/API-key patterns, PEM blocks, and the middle of iLink peer
 * ids. The redactor is deliberately independent of the account store so it can
 * be unit-tested without the harness or the network.
 */

import { appendFile, chmod, mkdir, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { resolveDshHome } from './bridge/state.mjs'

export const REDACTED = '***'
export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024
export const DEFAULT_MAX_FILES = 5

export const LOG_LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
})

const SECRET_KEY_RE =
  /^(?:authorization|authorizationtype|bot_?token|botToken|token|context_?token|contextToken|aes_?key|aesKey|typing_?ticket|typingTicket|qrcode|qrcode_?img_?content|qrcodeImgContent|password|secret|api_?key|apiKey|credential|credentials)$/i

const PEER_MASK_RE = /([A-Za-z0-9_-]{1,4})[A-Za-z0-9_.-]{1,}(@im\.(?:wechat|bot))/g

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
 * Redact one string. Idempotent: already-redacted text stays redacted.
 * @param {unknown} value
 * @returns {string}
 */
export function redactText(value) {
  let text = asText(value)
  if (text === '') return text

  // PEM blocks first: they span lines and can contain anything.
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    REDACTED,
  )

  // Authorization headers (Bearer or raw).
  text = text.replace(
    /\b(authorization\s*[:=]\s*)(?:(?:bearer)\s+)?[^\s,;'"}\]]+/gi,
    `$1${REDACTED}`,
  )

  // `token = "..."`, `bot_token: ...`, `qrcode_img_content = ...`, etc.
  text = text.replace(
    /\b(bot[_-]?token|context[_-]?token|token|aes[_-]?key|typing[_-]?ticket|qrcode[_-]?img[_-]?content|x-wechat-uin|password|secret|api[_-]?key)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;'"}\]]+)/gi,
    (match, key, separator, secret) => {
      if (secret === REDACTED || secret === `"${REDACTED}"` || secret === `'${REDACTED}'`) {
        return match
      }
      return `${key}${separator}${REDACTED}`
    },
  )

  // A bare Bearer token and common API-key formats.
  text = text.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, `Bearer ${REDACTED}`)
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, `sk-${REDACTED}`)

  // Login / QR query material.
  text = text.replace(
    /([?&](?:qrcode|qr|code|verify_code)=)[^&\s#]+/gi,
    `$1${REDACTED}`,
  )
  text = text.replace(
    /\b(ilink_user_id|ilinkUserId)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;'"}\]]+)/gi,
    (match, key, separator, peer) => {
      const bare = peer.replace(/^["']|["']$/g, '')
      const masked = bare.replace(PEER_MASK_RE, '$1***$2')
      return masked === bare ? match : `${key}${separator}${masked}`
    },
  )

  // Peer ids embedded in free text keep only a short prefix.
  text = text.replace(PEER_MASK_RE, '$1***$2')
  return text
}

function isSecretKey(key) {
  return typeof key === 'string' && SECRET_KEY_RE.test(key)
}

/**
 * Redact one value recursively. Errors lose their stack (it may embed request
 * headers) and objects/arrays are copied, bounded, and cycle-safe.
 *
 * @param {unknown} value
 * @param {object} [options]
 * @param {WeakSet<object>} [options.seen]
 * @param {number} [options.depth]
 * @param {number} [options.maxDepth]
 * @param {number} [options.maxArray]
 * @returns {unknown}
 */
export function redactValue(value, options = {}) {
  const seen = options.seen ?? new WeakSet()
  const depth = options.depth ?? 0
  const maxDepth = options.maxDepth ?? 6
  const maxArray = options.maxArray ?? 50

  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function') return '[function]'
  if (value instanceof Error) {
    return redactValue(
      {
        name: value.name,
        message: value.message,
        ...(value.code === undefined ? {} : { code: value.code }),
        ...(value.ret === undefined ? {} : { ret: value.ret }),
        ...(value.errcode === undefined ? {} : { errcode: value.errcode }),
      },
      { ...options, depth: depth + 1 },
    )
  }
  if (typeof value !== 'object') return redactText(value)
  if (seen.has(value)) return '[circular]'
  if (depth > maxDepth) return '[depth-limit]'
  seen.add(value)

  try {
    if (Array.isArray(value)) {
      return value.slice(0, maxArray).map((entry) =>
        redactValue(entry, { ...options, seen, depth: depth + 1, maxArray }),
      )
    }
    const result = {}
    for (const [key, child] of Object.entries(value).slice(0, maxArray)) {
      if (isSecretKey(key)) {
        result[key] = REDACTED
      } else {
        result[key] = redactValue(child, { ...options, seen, depth: depth + 1, maxArray })
      }
    }
    return result
  } finally {
    seen.delete(value)
  }
}

/** Replace a peer's local part with a short prefix, keeping the domain. */
export function maskPeer(peer) {
  const value = asText(peer)
  if (value === '') return ''
  return value.replace(PEER_MASK_RE, '$1***$2')
}

/**
 * Create a redacting JSONL logger.
 *
 * @param {object} [options]
 * @param {string} [options.level] - debug | info | warn | error | silent.
 * @param {string|null} [options.file] - sink path; null = memory only.
 * @param {string} [options.dshHome]
 * @param {() => number} [options.now]
 * @param {(record: object) => void} [options.onRecord] - test/embed hook; gets the redacted record.
 * @param {number} [options.maxBytes] - rotate above this size.
 * @param {number} [options.maxFiles]
 * @param {boolean} [options.mirror] - also print to stderr (already redacted).
 * @returns {Function & object} callable `(level, message, meta?)` logger.
 */
export function createLogger(options = {}) {
  const level = normalizeLevel(options.level)
  const file =
    options.file === null
      ? null
      : typeof options.file === 'string' && options.file !== ''
        ? options.file
        : join(resolveDshHome(options.dshHome), 'weixin', 'logs', 'app.jsonl')
  const now = typeof options.now === 'function' ? options.now : Date.now
  const onRecord = typeof options.onRecord === 'function' ? options.onRecord : null
  const maxBytes =
    Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_MAX_BYTES
  const maxFiles =
    Number.isSafeInteger(options.maxFiles) && options.maxFiles > 0
      ? options.maxFiles
      : DEFAULT_MAX_FILES
  const mirror = options.mirror === true

  let threshold = LOG_LEVELS[level] ?? LOG_LEVELS.info
  let chain = Promise.resolve()
  let closed = false

  function record(entryLevel, message, meta) {
    if (threshold > (LOG_LEVELS[entryLevel] ?? LOG_LEVELS.info) || closed) return
    const value = {
      time: new Date(now()).toISOString(),
      level: entryLevel,
      msg: redactText(message),
    }
    if (meta !== undefined) value.meta = redactValue(meta)
    if (onRecord) {
      try {
        onRecord(value)
      } catch {
        // A logging hook must never break the caller.
      }
    }
    if (mirror) {
      try {
        process.stderr.write(`${JSON.stringify(value)}\n`)
      } catch {
        // stderr may be closed.
      }
    }
    if (file === null) return
    const line = `${JSON.stringify(value)}\n`
    chain = chain.then(() => append(line)).catch(() => {})
  }

  async function append(line) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await rotateIfNeeded()
    await appendFile(file, line, { encoding: 'utf8', mode: 0o600 })
    await chmod(file, 0o600).catch(() => {})
  }

  async function rotateIfNeeded() {
    let size = 0
    try {
      size = (await stat(file)).size
    } catch {
      return
    }
    if (size < maxBytes) return
    for (let index = maxFiles - 1; index >= 1; index -= 1) {
      const from = index === 1 ? file : `${file}.${index - 1}`
      const to = `${file}.${index}`
      try {
        await rename(from, to)
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err
      }
    }
  }

  const logger = (entryLevel, message, meta) => record(String(entryLevel).toLowerCase(), message, meta)
  logger.debug = (message, meta) => record('debug', message, meta)
  logger.info = (message, meta) => record('info', message, meta)
  logger.warn = (message, meta) => record('warn', message, meta)
  logger.error = (message, meta) => record('error', message, meta)
  logger.child = (bindings) => {
    const child = (entryLevel, message, meta) => {
      const merged = { ...(bindings ?? {}), ...(meta && typeof meta === 'object' ? meta : {}) }
      record(String(entryLevel).toLowerCase(), message, merged)
    }
    return Object.assign(child, {
      debug: (message, meta) => child('debug', message, meta),
      info: (message, meta) => child('info', message, meta),
      warn: (message, meta) => child('warn', message, meta),
      error: (message, meta) => child('error', message, meta),
    })
  }
  logger.setLevel = (next) => {
    const normalized = normalizeLevel(next)
    threshold = LOG_LEVELS[normalized] ?? LOG_LEVELS.info
  }
  logger.getLevel = () => level
  logger.flush = () => chain
  logger.close = async () => {
    closed = true
    await chain
  }
  logger.file = file
  return logger
}

function normalizeLevel(level) {
  const value = typeof level === 'string' ? level.trim().toLowerCase() : ''
  return value in LOG_LEVELS ? value : 'info'
}

/** Default app log file (`$DSH_HOME/weixin/logs/app.jsonl`). */
export function defaultLogFile(dshHome) {
  return join(resolveDshHome(dshHome), 'weixin', 'logs', 'app.jsonl')
}
