/**
 * iLink QR login state machine (issue #67, 002 §2).
 *
 * Flow:
 *   start()  -> POST get_bot_qrcode?bot_type=3 (body: local_token_list)
 *   wait()   -> GET get_qrcode_status long-poll, handling all eight statuses
 *   refresh()/submitVerifyCode() are exposed for the settings page.
 *
 * `qrcode_img_content` is the only value meant for display; it stays in memory
 * and is never written to disk or logs (003 §5). The poll token (`qrcode`) is
 * private to this object.
 */

import {
  DEFAULT_BOT_TYPE,
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  QR_STATUS,
} from './constants.mjs'
import { IlinkError, IlinkErrorCode } from './errors.mjs'
import { requestJson } from './http.mjs'

/** Local QR validity (002 §2). */
export const DEFAULT_QR_TTL_MS = 5 * 60 * 1000
/** Auto-refresh attempts after the initial QR (002 §2). */
export const MAX_QR_REFRESH = 3
const DEFAULT_POLL_INTERVAL_MS = 1_000
const DEFAULT_QR_REQUEST_TIMEOUT_MS = 15_000

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(abortError())
    }
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function normalizeRedirectBase(host) {
  const value = String(host ?? '').trim()
  if (value === '') return null
  const candidate = /^https?:\/\//i.test(value) ? value : `https://${value}`
  try {
    const url = new URL(candidate)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

function credentialsFrom(response) {
  const botToken = firstString(response.bot_token)
  const botId = firstString(response.ilink_bot_id)
  const baseUrl = firstString(response.baseurl)
  const userId = firstString(response.ilink_user_id)
  if (!botToken && !botId && !baseUrl && !userId) return null
  return { botToken, botId, baseUrl, userId }
}

async function callSafely(fn, payload) {
  if (typeof fn !== 'function') return
  try {
    await fn(payload)
  } catch {
    /* observer callbacks must not break login */
  }
}

/**
 * Fetch a fresh QR code.
 *
 * @returns {Promise<{qrcode: string, qrcodeImgContent: string}>}
 */
export async function requestQrCode(options = {}) {
  const botType = options.botType ?? DEFAULT_BOT_TYPE
  const localTokenList = Array.isArray(options.localTokenList)
    ? options.localTokenList.filter((token) => typeof token === 'string' && token !== '')
    : []
  const endpoint = `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`
  const response = await requestJson({
    fetch: options.fetch,
    logger: options.logger,
    appId: options.appId,
    clientVersion: options.clientVersion,
    baseUrl: options.baseUrl ?? DEFAULT_ILINK_BASE_URL,
    endpoint,
    method: 'POST',
    body: { local_token_list: localTokenList },
    timeoutMs: options.timeoutMs ?? DEFAULT_QR_REQUEST_TIMEOUT_MS,
    signal: options.signal,
    label: 'getBotQrcode',
  })
  if (typeof response.qrcode !== 'string' || response.qrcode === '') {
    throw new IlinkError(IlinkErrorCode.LOGIN_FAILED, 'get_bot_qrcode returned no qrcode')
  }
  if (
    typeof response.qrcode_img_content !== 'string' ||
    response.qrcode_img_content === ''
  ) {
    throw new IlinkError(
      IlinkErrorCode.LOGIN_FAILED,
      'get_bot_qrcode returned no qrcode_img_content',
    )
  }
  return { qrcode: response.qrcode, qrcodeImgContent: response.qrcode_img_content }
}

/**
 * One QR status long-poll. Timeouts / gateway errors are reported as
 * `{ status: 'wait' }` so the caller simply polls again (002 §2).
 */
export async function getQrCodeStatus(options = {}) {
  const qrcode = String(options.qrcode ?? '')
  if (qrcode === '') {
    throw new IlinkError(IlinkErrorCode.INVALID_REQUEST, 'get_qrcode_status requires qrcode')
  }
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`
  if (typeof options.verifyCode === 'string' && options.verifyCode !== '') {
    endpoint += `&verify_code=${encodeURIComponent(options.verifyCode)}`
  }
  try {
    const response = await requestJson({
      fetch: options.fetch,
      logger: options.logger,
      appId: options.appId,
      clientVersion: options.clientVersion,
      baseUrl: options.baseUrl ?? DEFAULT_ILINK_BASE_URL,
      endpoint,
      method: 'GET',
      timeoutMs: options.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS,
      signal: options.signal,
      label: 'getQrcodeStatus',
    })
    return response
  } catch (error) {
    if (error instanceof IlinkError && error.code === IlinkErrorCode.ABORTED) throw error
    if (options.signal?.aborted) {
      throw new IlinkError(IlinkErrorCode.ABORTED, 'getQrcodeStatus aborted')
    }
    return { status: QR_STATUS.WAIT }
  }
}

export class QrLogin {
  #fetch
  #logger
  #baseUrl
  #botType
  #appId
  #channelVersion
  #pollIntervalMs
  #timeoutMs
  #qrTtlMs
  #longPollTimeoutMs
  #maxRefreshes
  #sleep
  #now
  #requestVerifyCode
  #qrcode = ''
  #qrcodeImgContent = ''
  #effectiveBaseUrl
  #expiresAt = 0
  #refreshCount = 0
  #pollCount = 0
  #verifyAttempts = 0
  #pendingVerifyCode = undefined
  #localTokenList = []

  constructor(options = {}) {
    this.#fetch = options.fetch
    this.#logger = options.logger
    this.#baseUrl = options.baseUrl ?? DEFAULT_ILINK_BASE_URL
    this.#botType = options.botType ?? DEFAULT_BOT_TYPE
    this.#appId = options.appId
    this.#channelVersion = options.channelVersion
    this.#pollIntervalMs = positiveInteger(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS)
    this.#timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_QR_TTL_MS)
    this.#qrTtlMs = positiveInteger(options.qrTtlMs, DEFAULT_QR_TTL_MS)
    this.#longPollTimeoutMs = positiveInteger(
      options.longPollTimeoutMs,
      DEFAULT_LONG_POLL_TIMEOUT_MS,
    )
    this.#maxRefreshes = Number.isSafeInteger(options.maxRefreshes) && options.maxRefreshes >= 0
      ? options.maxRefreshes
      : MAX_QR_REFRESH
    this.#sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep
    this.#now = typeof options.now === 'function' ? options.now : Date.now
    this.#requestVerifyCode =
      typeof options.requestVerifyCode === 'function' ? options.requestVerifyCode : null
    this.#effectiveBaseUrl = this.#baseUrl
  }

  get started() {
    return this.#qrcode !== ''
  }

  get qrcodeImgContent() {
    return this.#qrcodeImgContent
  }

  get expiresAt() {
    return this.#expiresAt
  }

  get refreshCount() {
    return this.#refreshCount
  }

  /** Fetch the initial QR code (also used by the settings page refresh button). */
  async start({ localTokenList, signal } = {}) {
    this.#localTokenList = Array.isArray(localTokenList) ? localTokenList : []
    const result = await requestQrCode({
      fetch: this.#fetch,
      logger: this.#logger,
      appId: this.#appId,
      clientVersion: this.#channelVersion,
      baseUrl: this.#baseUrl,
      botType: this.#botType,
      localTokenList: this.#localTokenList,
      signal,
    })
    this.#qrcode = result.qrcode
    this.#qrcodeImgContent = result.qrcodeImgContent
    this.#effectiveBaseUrl = this.#baseUrl
    this.#expiresAt = this.#now() + this.#qrTtlMs
    this.#refreshCount = 0
    this.#pollCount = 0
    this.#verifyAttempts = 0
    this.#pendingVerifyCode = undefined
    return { qrcodeImgContent: this.#qrcodeImgContent, expiresAt: this.#expiresAt }
  }

  /** Replace the current QR code; `maxRefreshes` bounds automatic refreshes. */
  async refresh({ signal } = {}) {
    if (this.#refreshCount >= this.#maxRefreshes) {
      throw new IlinkError(
        IlinkErrorCode.QR_REFRESH_LIMIT,
        `QR code expired more than ${this.#maxRefreshes} times`,
      )
    }
    const result = await requestQrCode({
      fetch: this.#fetch,
      logger: this.#logger,
      appId: this.#appId,
      clientVersion: this.#channelVersion,
      baseUrl: this.#baseUrl,
      botType: this.#botType,
      localTokenList: this.#localTokenList,
      signal,
    })
    this.#qrcode = result.qrcode
    this.#qrcodeImgContent = result.qrcodeImgContent
    this.#effectiveBaseUrl = this.#baseUrl
    this.#expiresAt = this.#now() + this.#qrTtlMs
    this.#refreshCount += 1
    this.#pendingVerifyCode = undefined
    return {
      qrcodeImgContent: this.#qrcodeImgContent,
      expiresAt: this.#expiresAt,
      refreshCount: this.#refreshCount,
    }
  }

  /** Store the phone PIN; the next poll carries it as `verify_code`. */
  submitVerifyCode(code) {
    const value = String(code ?? '').trim()
    if (!/^\d{1,16}$/.test(value)) {
      throw new IlinkError(
        IlinkErrorCode.INVALID_REQUEST,
        'verify code must be a short numeric PIN',
      )
    }
    this.#pendingVerifyCode = value
    return this
  }

  /** One status poll; redirect handling updates the effective base URL. */
  async poll({ signal } = {}) {
    if (!this.started) {
      throw new IlinkError(IlinkErrorCode.INVALID_REQUEST, 'QR login has not started')
    }
    this.#pollCount += 1
    const response = await getQrCodeStatus({
      fetch: this.#fetch,
      logger: this.#logger,
      appId: this.#appId,
      clientVersion: this.#channelVersion,
      baseUrl: this.#effectiveBaseUrl,
      qrcode: this.#qrcode,
      verifyCode: this.#pendingVerifyCode,
      timeoutMs: this.#longPollTimeoutMs,
      signal,
    })
    if (response.status === QR_STATUS.SCANED_BUT_REDIRECT) {
      const redirected = normalizeRedirectBase(response.redirect_host)
      if (redirected) this.#effectiveBaseUrl = redirected
    }
    return response
  }

  async #refreshAfterStatus(onQrCode, signal) {
    try {
      const info = await this.refresh({ signal })
      await callSafely(onQrCode, info)
      return { ok: true }
    } catch (error) {
      if (error instanceof IlinkError && error.code === IlinkErrorCode.ABORTED) {
        return { ok: false, aborted: true }
      }
      return { ok: false, error }
    }
  }

  /**
   * Drive the login until a terminal state.
   *
   * Returns one of:
   *   { connected: true, alreadyConnected: false, credentials, status: 'confirmed' }
   *   { connected: true, alreadyConnected: true, keepExistingToken: true, credentials }
   *   { connected: false, reason: 'need_verifycode' }  // caller may submit + wait again
   *   { connected: false, reason: 'expired'|'verify_code_blocked'|'timeout'|'aborted'|... }
   */
  async wait({ requestVerifyCode, onQrCode, onStatus, signal, timeoutMs } = {}) {
    if (!this.started) await this.start({ signal })
    const verifyCallback =
      typeof requestVerifyCode === 'function' ? requestVerifyCode : this.#requestVerifyCode
    const deadline = this.#now() + (timeoutMs ?? this.#timeoutMs)

    while (this.#now() < deadline) {
      let response
      try {
        response = await this.poll({ signal })
      } catch (error) {
        if (error instanceof IlinkError && error.code === IlinkErrorCode.ABORTED) {
          return { connected: false, reason: 'aborted' }
        }
        return { connected: false, reason: 'error', error }
      }

      await callSafely(onStatus, {
        status: response.status,
        attempt: this.#pollCount,
        refreshCount: this.#refreshCount,
      })

      let sleepAfter = true
      switch (response.status) {
        case QR_STATUS.WAIT:
          break
        case QR_STATUS.SCANED:
          // A carried verify_code that gets this far was accepted.
          this.#pendingVerifyCode = undefined
          break
        case QR_STATUS.NEED_VERIFYCODE: {
          if (!verifyCallback) {
            return { connected: false, reason: 'need_verifycode', status: response.status }
          }
          const rejected = Boolean(this.#pendingVerifyCode)
          this.#verifyAttempts += 1
          let code
          try {
            code = await verifyCallback({
              attempt: this.#verifyAttempts,
              rejected,
            })
          } catch {
            return { connected: false, reason: 'need_verifycode', status: response.status }
          }
          if (typeof code !== 'string' || code.trim() === '') {
            return { connected: false, reason: 'need_verifycode', status: response.status }
          }
          this.submitVerifyCode(code)
          sleepAfter = false
          break
        }
        case QR_STATUS.VERIFY_CODE_BLOCKED: {
          this.#pendingVerifyCode = undefined
          this.#verifyAttempts = 0
          const refreshed = await this.#refreshAfterStatus(onQrCode, signal)
          if (refreshed.aborted) return { connected: false, reason: 'aborted' }
          if (!refreshed.ok) {
            return {
              connected: false,
              reason: 'verify_code_blocked',
              status: response.status,
              error: refreshed.error,
            }
          }
          sleepAfter = false
          break
        }
        case QR_STATUS.EXPIRED: {
          const refreshed = await this.#refreshAfterStatus(onQrCode, signal)
          if (refreshed.aborted) return { connected: false, reason: 'aborted' }
          if (!refreshed.ok) {
            return {
              connected: false,
              reason: 'expired',
              status: response.status,
              error: refreshed.error,
            }
          }
          sleepAfter = false
          break
        }
        case QR_STATUS.SCANED_BUT_REDIRECT:
          // `poll()` already switched the effective base URL.
          break
        case QR_STATUS.BINDED_REDIRECT:
          return {
            connected: true,
            alreadyConnected: true,
            keepExistingToken: true,
            credentials: credentialsFrom(response),
            status: response.status,
          }
        case QR_STATUS.CONFIRMED: {
          const credentials = credentialsFrom(response)
          if (!credentials?.botId) {
            return {
              connected: false,
              reason: 'confirmed_missing_bot_id',
              status: response.status,
            }
          }
          return {
            connected: true,
            alreadyConnected: false,
            credentials,
            status: response.status,
          }
        }
        default:
          return {
            connected: false,
            reason: 'unknown_status',
            status: response.status,
          }
      }

      if (sleepAfter) {
        try {
          await this.#sleep(this.#pollIntervalMs, signal)
        } catch {
          return { connected: false, reason: 'aborted' }
        }
      }
    }

    return { connected: false, reason: 'timeout' }
  }
}

/** Create a QR login state machine. */
export function createQrLogin(options = {}) {
  return new QrLogin(options)
}
