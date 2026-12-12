/**
 * QR pairing (design §4): one persistent single slot, no TTL, no refresh, no
 * revoke. Each `pair` call mints a new slot id, a new plugin public key and a
 * one-time nonce; the QR is
 *
 *   <base-url>/?token=<dsh launch token>#dsh-harmony-v3=<base64url(ticket)>
 *
 * The query token is dsh's own launch credential and is used by the App once
 * for the 303 + `Set-Cookie` exchange. The fragment is read by the App only;
 * the server never parses it. Neither the token nor the full URL is stored or
 * logged by this plugin.
 */

import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'

import { PAIR_STATUS, deviceKeyOf } from './devices.mjs'
import { prefixOf } from './paths.mjs'

/** Visible marker for the binding control message (design §4.3.1). */
export const BIND_MARKER = 'DSH_HARMONY_BIND_V1'

/** QR fragment key carrying the pairing ticket. */
export const QR_FRAGMENT_KEY = 'dsh-harmony-v3'

/** Stable failure codes; they never carry a URL or a token. */
export const PAIR_ERROR = Object.freeze({
  NO_PUBLIC_URL: 'NO_PUBLIC_URL',
  NO_LAUNCH_TOKEN: 'NO_LAUNCH_TOKEN',
  INVALID_BASE_URL: 'INVALID_BASE_URL',
  NO_ACTIVE_SLOT: 'NO_ACTIVE_SLOT',
  SLOT_MISMATCH: 'SLOT_MISMATCH',
  NONCE_MISMATCH: 'NONCE_MISMATCH',
  NONCE_REPLAYED: 'NONCE_REPLAYED',
  INVALID_DEVICE_KEY: 'INVALID_DEVICE_KEY',
  INVALID_MESSAGE: 'INVALID_MESSAGE',
  CODE_MISMATCH: 'CODE_MISMATCH',
})

/** Unambiguous alphabet: no 0/O/1/I, so a code read aloud or copied by hand survives. */
const PAIR_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** Readable pairing-code shape: two groups of four, e.g. `K7QM-3ZPA`. */
export const PAIR_CODE_PATTERN = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/

/**
 * Mint one readable pairing code.
 *
 * The code is the no-camera path: the Plugins page shows it and the App sends it back in
 * the binding control message instead of reading a QR fragment (design §4.2.1).
 * @returns {string} `XXXX-XXXX`
 */
export function mintPairCode() {
  const pick = () => {
    const bytes = randomBytes(8)
    let out = ''
    for (let i = 0; i < 8; i += 1) out += PAIR_CODE_ALPHABET[bytes[i] % PAIR_CODE_ALPHABET.length]
    return out
  }
  const raw = pick()
  return `${raw.slice(0, 4)}-${raw.slice(4)}`
}

/**
 * Compare two pairing codes without leaking the length or the position of a mismatch.
 * @param {unknown} actual
 * @param {unknown} expected
 * @returns {boolean}
 */
export function pairCodeMatches(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || expected === '') return false
  const a = Buffer.from(actual.trim().toUpperCase(), 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

/**
 * @param {unknown} value
 * @param {number} [minLength]
 * @returns {boolean}
 */
export function isBase64Url(value, minLength = 16) {
  return typeof value === 'string' && value.length >= minLength && BASE64URL_RE.test(value)
}

/**
 * Base64url-encode a UTF-8 string.
 * @param {string} text
 * @returns {string}
 */
export function toBase64Url(text) {
  return Buffer.from(text, 'utf8').toString('base64url')
}

/**
 * Decode a base64url UTF-8 string; throws on invalid input.
 * @param {string} value
 * @returns {string}
 */
export function fromBase64Url(value) {
  if (!isBase64Url(value, 1)) throw new TypeError('invalid base64url value')
  return Buffer.from(value, 'base64url').toString('utf8')
}

/**
 * Normalize a public base URL: `https://host[:port][/prefix]`, no query, no
 * fragment, no trailing slash. Only `http(s)` is accepted (design §4.5).
 * @param {string} value
 * @returns {{ baseUrl: string, loopback: boolean }}
 */
export function normalizeBaseUrl(value) {
  let parsed
  try {
    parsed = new URL(String(value))
  } catch {
    throw Object.assign(new TypeError('base url must be an absolute http(s) URL'), {
      code: PAIR_ERROR.INVALID_BASE_URL,
    })
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw Object.assign(new TypeError('base url must use http or https'), {
      code: PAIR_ERROR.INVALID_BASE_URL,
    })
  }
  parsed.search = ''
  parsed.hash = ''
  const baseUrl = parsed.toString().replace(/\/+$/, '')
  const loopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]' ||
    parsed.hostname === '::1'
  return { baseUrl, loopback }
}

/**
 * Build the full QR URL from the base URL, the dsh launch token and a ticket.
 * @param {{ baseUrl: string, token: string, ticket: object }} input
 * @returns {string}
 */
export function buildQrUrl(input) {
  const { baseUrl } = normalizeBaseUrl(input.baseUrl)
  const token = typeof input.token === 'string' ? input.token : ''
  if (token === '') {
    throw Object.assign(new TypeError('a dsh launch token is required'), {
      code: PAIR_ERROR.NO_LAUNCH_TOKEN,
    })
  }
  const fragment = toBase64Url(JSON.stringify(input.ticket))
  return `${baseUrl}/?token=${encodeURIComponent(token)}#${QR_FRAGMENT_KEY}=${fragment}`
}

/**
 * Decode the ticket from a full QR URL (used by tests and the bind CLI).
 * @param {string} qrUrl
 * @returns {object|null}
 */
export function decodeQrUrl(qrUrl) {
  if (typeof qrUrl !== 'string') return null
  const at = qrUrl.indexOf(`#${QR_FRAGMENT_KEY}=`)
  if (at === -1) return null
  try {
    return JSON.parse(fromBase64Url(qrUrl.slice(at + QR_FRAGMENT_KEY.length + 2)))
  } catch {
    return null
  }
}

function generatePluginKeyPair() {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const der = publicKey.export({ type: 'spki', format: 'der' })
  return { publicKey: der.toString('base64url') }
}

function nonceHashOf(nonce) {
  return createHash('sha256').update(nonce, 'utf8').digest('hex')
}

/**
 * Validate the App-declared device public key: an EC P-256 SPKI in base64url.
 * @param {string} value
 * @returns {boolean}
 */
export function isDevicePublicKey(value) {
  if (!isBase64Url(value, 40)) return false
  try {
    const key = createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ec'
  } catch {
    return false
  }
}

/**
 * Single-slot pairing service.
 *
 * @param {object} options
 * @param {ReturnType<import('./devices.mjs').createDeviceStore>} options.store
 * @param {(level: string, message: string, meta?: object) => void} [options.log]
 * @param {() => number} [options.now]
 */
export function createPairingService(options) {
  const store = options?.store
  if (!store || typeof store.load !== 'function') {
    throw new TypeError('createPairingService requires a device store')
  }
  const log = typeof options.log === 'function' ? options.log : () => {}
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  async function status() {
    store.invalidate()
    return store.redacted()
  }

  /**
   * Mint a new slot and return the QR URL. The caller owns printing it: this
   * function never logs the URL or the token.
   *
   * @param {{ baseUrl: string, token: string, name?: string }} input
   */
  async function startPair(input = {}) {
    if (typeof input.baseUrl !== 'string' || input.baseUrl.trim() === '') {
      return { ok: false, code: PAIR_ERROR.NO_PUBLIC_URL }
    }
    if (typeof input.token !== 'string' || input.token.trim() === '') {
      return { ok: false, code: PAIR_ERROR.NO_LAUNCH_TOKEN }
    }
    let normalized
    try {
      normalized = normalizeBaseUrl(input.baseUrl)
    } catch (error) {
      return { ok: false, code: error?.code ?? PAIR_ERROR.INVALID_BASE_URL }
    }

    const slotId = randomUUID()
    const pairCode = mintPairCode()
    const { publicKey: pluginPubKey } = generatePluginKeyPair()
    const createdAt = now()
    const name = typeof input.name === 'string' ? input.name.slice(0, 80) : ''

    const ticket = { v: 3, slotId, pluginPubKey, ...(name === '' ? {} : { name }) }
    const qrUrl = buildQrUrl({ baseUrl: normalized.baseUrl, token: input.token, ticket })

    await store.load()
    const previous = await store.redacted()
    await store.savePairState({
      version: 3,
      slotId,
      pairCode,
      pluginPubKey,
      usedNonces: [],
      status: PAIR_STATUS.WAITING,
      name,
      sessionId: '',
      deviceKey: '',
      createdAt,
      updatedAt: createdAt,
      ...(previous.bound && previous.deviceKeyPrefix !== ''
        ? { replacedDeviceKeyPrefix: previous.deviceKeyPrefix }
        : {}),
    })
    log('info', 'harmony pairing slot created', {
      slotIdPrefix: prefixOf(slotId),
      loopback: normalized.loopback,
    })
    return {
      ok: true,
      status: PAIR_STATUS.WAITING,
      slotId,
      pairCode,
      slotIdPrefix: prefixOf(slotId),
      pluginPubKeyPrefix: prefixOf(pluginPubKey, 12),
      name,
      qrUrl,
      loopback: normalized.loopback,
      createdAt,
      fragmentKey: QR_FRAGMENT_KEY,
    }
  }

  /**
   * Handle a `DSH_HARMONY_BIND_V1` payload. The cookie behind the request is
   * already authenticated by dsh Connection; this validates the slot binding
   * only (design §4.3.1 step 4).
   *
   * @param {object} payload
   * @param {{ sessionId?: string }} [context]
   */
  async function confirm(payload, context = {}) {
    if (payload === null || typeof payload !== 'object') {
      return { ok: false, code: PAIR_ERROR.INVALID_MESSAGE }
    }
    const slotId = typeof payload.slotId === 'string' ? payload.slotId : ''
    // The no-camera path: the App may claim the slot with the readable code instead of the
    // slot id it would have read from a QR fragment (design §4.2.1).
    const code = typeof payload.code === 'string' ? payload.code : ''
    const devicePubKey = typeof payload.devicePubKey === 'string' ? payload.devicePubKey : ''
    const nonce = typeof payload.nonce === 'string' ? payload.nonce : ''
    const deviceId =
      typeof payload.deviceId === 'string' && payload.deviceId !== ''
        ? payload.deviceId
        : devicePubKey
    const name = typeof payload.name === 'string' ? payload.name.slice(0, 80) : ''
    const sessionId = typeof context.sessionId === 'string' ? context.sessionId : ''

    if (!isBase64Url(nonce, 16)) return { ok: false, code: PAIR_ERROR.NONCE_MISMATCH }
    if (!isDevicePublicKey(devicePubKey)) return { ok: false, code: PAIR_ERROR.INVALID_DEVICE_KEY }

    store.invalidate()
    await store.load()
    const pairState = store.getPairState()
    const binding = store.getBinding()
    if (pairState === null || pairState.slotId === '') {
      return { ok: false, code: PAIR_ERROR.NO_ACTIVE_SLOT }
    }
    if (code !== '') {
      if (!pairCodeMatches(code, pairState.pairCode)) {
        log('warn', 'harmony bind rejected: pairing code mismatch', {
          activeSlotIdPrefix: prefixOf(pairState.slotId),
        })
        return { ok: false, code: PAIR_ERROR.CODE_MISMATCH }
      }
    } else if (slotId === '' || slotId !== pairState.slotId) {
      // A stale QR from another deployment must not poison the live slot.
      log('warn', 'harmony bind rejected: slot mismatch', {
        slotIdPrefix: prefixOf(slotId),
        activeSlotIdPrefix: prefixOf(pairState.slotId),
      })
      return { ok: false, code: PAIR_ERROR.SLOT_MISMATCH }
    }

    const deviceKey = deviceKeyOf(pairState.slotId, deviceId)
    const nonceHash = nonceHashOf(nonce)
    const alreadyBoundSameDevice =
      binding !== null && binding.deviceKey === deviceKey && binding.status === PAIR_STATUS.BOUND

    // Idempotent replay: same slot + same device + already bound.
    if (alreadyBoundSameDevice) {
      const nextSessionId = sessionId !== '' ? sessionId : binding.sessionId
      await store.saveBinding({ ...binding, sessionId: nextSessionId })
      log('info', 'harmony bind repeated (idempotent)', {
        slotIdPrefix: prefixOf(pairState.slotId),
        deviceKeyPrefix: prefixOf(deviceKey),
      })
      return {
        ok: true,
        status: PAIR_STATUS.BOUND,
        slotIdPrefix: prefixOf(pairState.slotId),
        deviceKeyPrefix: prefixOf(deviceKey),
        sessionId: nextSessionId,
        idempotent: true,
      }
    }

    const replay = pairState.usedNonces.includes(nonceHash)
    if (replay) {
      return { ok: false, code: PAIR_ERROR.NONCE_REPLAYED }
    }

    const nowValue = now()
    const replacedDeviceKeyPrefix =
      binding !== null && binding.deviceKey !== deviceKey ? prefixOf(binding.deviceKey) : ''

    await store.saveBinding({
      version: 1,
      slotId: pairState.slotId,
      deviceKey,
      devicePubKey,
      name,
      sessionId,
      status: PAIR_STATUS.BOUND,
      boundAt: nowValue,
      updatedAt: nowValue,
    })
    await store.saveState({
      version: 1,
      sessionId,
      slotIdPrefix: prefixOf(pairState.slotId),
      deviceKeyPrefix: prefixOf(deviceKey),
      updatedAt: nowValue,
      ...(replacedDeviceKeyPrefix === '' ? {} : { replacedAt: nowValue }),
    })
    await store.savePairState({
      ...pairState,
      status: PAIR_STATUS.BOUND,
      deviceKey,
      usedNonces: [...pairState.usedNonces, nonceHash].slice(-20),
      sessionId,
      ...(name === '' ? {} : { name }),
      ...(replacedDeviceKeyPrefix === ''
        ? {}
        : { replacedDeviceKeyPrefix }),
      updatedAt: nowValue,
    })
    log('info', 'harmony device bound', {
      slotIdPrefix: prefixOf(pairState.slotId),
      deviceKeyPrefix: prefixOf(deviceKey),
      replacedDeviceKeyPrefix,
    })
    return {
      ok: true,
      status: PAIR_STATUS.BOUND,
      slotIdPrefix: prefixOf(pairState.slotId),
      deviceKeyPrefix: prefixOf(deviceKey),
      sessionId,
      ...(replacedDeviceKeyPrefix === '' ? {} : { replacedDeviceKeyPrefix }),
    }
  }

  return { startPair, confirm, status }
}
