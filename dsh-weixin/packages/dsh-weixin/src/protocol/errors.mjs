/**
 * iLink protocol errors and ret/HTTP/transport mapping (issue #67, 002 §6).
 *
 * Every failure surfaced by the protocol layer is an `IlinkError` carrying:
 *   - `code`: stable string (`STALE_TOKEN`, `AUTH_FAILED`, `TIMEOUT`, ...);
 *   - `ret` / `errcode` / `errmsg`: server fields when present;
 *   - `status`: HTTP status when the failure happened at the transport layer;
 *   - `retryable`: whether the caller may retry the same request.
 *
 * The `-14` mapping is the important one: the poller must stop instead of
 * retrying forever (002 §6).
 */

export const IlinkErrorCode = Object.freeze({
  STALE_TOKEN: 'STALE_TOKEN',
  AUTH_FAILED: 'AUTH_FAILED',
  API_ERROR: 'API_ERROR',
  HTTP_CLIENT_ERROR: 'HTTP_CLIENT_ERROR',
  HTTP_SERVER_ERROR: 'HTTP_SERVER_ERROR',
  HTTP_RATE_LIMITED: 'HTTP_RATE_LIMITED',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  INVALID_REQUEST: 'INVALID_REQUEST',
  NETWORK_ERROR: 'NETWORK_ERROR',
  TIMEOUT: 'TIMEOUT',
  ABORTED: 'ABORTED',
  TYPING_UNAVAILABLE: 'TYPING_UNAVAILABLE',
  LOGIN_FAILED: 'LOGIN_FAILED',
  LOGIN_TIMEOUT: 'LOGIN_TIMEOUT',
  QR_REFRESH_LIMIT: 'QR_REFRESH_LIMIT',
  VERIFY_CODE_REQUIRED: 'VERIFY_CODE_REQUIRED',
})

/** Stable error code returned by the server for an expired bot token. */
export const STALE_TOKEN_ERRCODE = -14
/** Server-side prepare/authorization failure (002 §6). */
export const AUTH_FAILED_ERRCODE = -2

export class IlinkError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {object} [options]
   * @param {number} [options.ret]
   * @param {number} [options.errcode]
   * @param {string} [options.errmsg]
   * @param {number} [options.status]
   * @param {boolean} [options.retryable]
   * @param {unknown} [options.cause]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'IlinkError'
    this.code = String(code)
    if (options.ret !== undefined) this.ret = options.ret
    if (options.errcode !== undefined) this.errcode = options.errcode
    if (options.errmsg !== undefined) this.errmsg = String(options.errmsg).slice(0, 300)
    if (options.status !== undefined) this.status = options.status
    this.retryable = Boolean(options.retryable)
  }
}

function toInteger(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

/** Map a server `ret`/`errcode` pair to a stable code. */
export function errorCodeForRet(ret, errcode) {
  const values = [toInteger(errcode), toInteger(ret)]
  if (values.includes(STALE_TOKEN_ERRCODE)) return IlinkErrorCode.STALE_TOKEN
  if (values.includes(AUTH_FAILED_ERRCODE)) return IlinkErrorCode.AUTH_FAILED
  return IlinkErrorCode.API_ERROR
}

/** Build the error for a non-zero server response. */
export function mapRetError({ ret, errcode, errmsg } = {}, label = 'iLink request') {
  const code = errorCodeForRet(ret, errcode)
  const retryable = false
  const detail = errmsg ? `: ${String(errmsg).slice(0, 200)}` : ''
  return new IlinkError(code, `${label} failed (ret=${toInteger(ret)}, errcode=${toInteger(errcode)})${detail}`, {
    ret: toInteger(ret),
    errcode: toInteger(errcode),
    errmsg,
    retryable,
  })
}

/**
 * Validate an API response and throw on a non-zero `ret`/`errcode`.
 * Returns the same object so callers can chain.
 */
export function assertIlinkResponse(response, label = 'iLink request') {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    throw new IlinkError(IlinkErrorCode.INVALID_RESPONSE, `${label} returned no JSON object`)
  }
  const ret = toInteger(response.ret)
  const errcode = toInteger(response.errcode)
  if (ret !== 0 || errcode !== 0) {
    throw mapRetError({ ret, errcode, errmsg: response.errmsg }, label)
  }
  return response
}

/** Map an HTTP failure status to an `IlinkError`. */
export function mapHttpStatus(status, options = {}) {
  const label = options.label ?? 'iLink request'
  const serverError = options.body
  if (serverError && typeof serverError === 'object') {
    const ret = toInteger(serverError.ret)
    const errcode = toInteger(serverError.errcode)
    if (ret !== 0 || errcode !== 0) {
      const mapped = mapRetError({ ret, errcode, errmsg: serverError.errmsg }, label)
      mapped.status = status
      return mapped
    }
  }

  const base = { status }
  if (status === 401 || status === 403) {
    return new IlinkError(IlinkErrorCode.AUTH_FAILED, `${label} returned HTTP ${status}`, {
      ...base,
      retryable: false,
    })
  }
  if (status === 429) {
    return new IlinkError(IlinkErrorCode.HTTP_RATE_LIMITED, `${label} returned HTTP 429`, {
      ...base,
      retryable: true,
    })
  }
  if (status >= 500) {
    return new IlinkError(IlinkErrorCode.HTTP_SERVER_ERROR, `${label} returned HTTP ${status}`, {
      ...base,
      retryable: true,
    })
  }
  if (status >= 400) {
    return new IlinkError(IlinkErrorCode.HTTP_CLIENT_ERROR, `${label} returned HTTP ${status}`, {
      ...base,
      retryable: false,
    })
  }
  return new IlinkError(IlinkErrorCode.HTTP_CLIENT_ERROR, `${label} returned HTTP ${status}`, {
    ...base,
    retryable: false,
  })
}

function isAbortError(error) {
  return (
    error?.name === 'AbortError' ||
    error?.code === 'ABORT_ERR' ||
    error?.code === 'ERR_CANCELED'
  )
}

/**
 * Map a thrown fetch/abort/network error.
 *
 * `aborted` means the caller's external signal (channel stop) fired; otherwise
 * an AbortError is our own timeout.
 */
export function mapFetchError(error, { aborted = false, label = 'iLink request' } = {}) {
  if (aborted) {
    return new IlinkError(IlinkErrorCode.ABORTED, `${label} aborted`, {
      cause: error,
      retryable: false,
    })
  }
  if (isAbortError(error)) {
    return new IlinkError(IlinkErrorCode.TIMEOUT, `${label} timed out`, {
      cause: error,
      retryable: true,
    })
  }
  return new IlinkError(IlinkErrorCode.NETWORK_ERROR, `${label} network request failed`, {
    cause: error,
    retryable: true,
  })
}

/** True when the error means the bot token must be re-scanned. */
export function isStaleTokenError(error) {
  if (error instanceof IlinkError && error.code === IlinkErrorCode.STALE_TOKEN) return true
  if (error?.code === IlinkErrorCode.STALE_TOKEN || error?.code === '-14') return true
  return (
    toInteger(error?.ret) === STALE_TOKEN_ERRCODE ||
    toInteger(error?.errcode) === STALE_TOKEN_ERRCODE
  )
}
