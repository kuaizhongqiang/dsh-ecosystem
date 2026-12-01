/**
 * JSON transport for iLink (issue #67, 002 §2/§6).
 *
 * Responsibilities:
 *   - build the fixed headers (via `headers.mjs`) and resolve the base URL;
 *   - combine the caller's abort signal with a per-request timeout;
 *   - map transport/HTTP failures to `IlinkError`;
 *   - parse JSON losslessly for uint64 message ids;
 *   - never log headers, bodies, query strings or tokens (003 §5).
 */

import {
  IlinkError,
  IlinkErrorCode,
  mapFetchError,
  mapHttpStatus,
} from './errors.mjs'
import { buildCommonHeaders, buildHeaders } from './headers.mjs'

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id'])

/**
 * JSON.parse with uint64 id quoting. `message_id`/`msg_id`/`svr_id` are
 * numbers on the wire but exceed `Number.MAX_SAFE_INTEGER`; the upstream
 * client quotes them before parsing. This scanner only rewrites object
 * property values, never text inside strings.
 */
export function parseWeixinApiJson(rawText) {
  if (typeof rawText !== 'string' || rawText.trim() === '') {
    throw new IlinkError(IlinkErrorCode.INVALID_RESPONSE, 'iLink returned an empty body')
  }

  let output = ''
  let index = 0
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index]
      index += 1
      continue
    }

    const stringStart = index
    index += 1
    let escaped = false
    while (index < rawText.length) {
      const char = rawText[index]
      index += 1
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') break
    }
    const stringToken = rawText.slice(stringStart, index)
    output += stringToken

    let cursor = index
    while (/\s/.test(rawText[cursor] ?? '')) cursor += 1
    if (rawText[cursor] !== ':') continue

    let key
    try {
      key = JSON.parse(stringToken)
    } catch {
      continue
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue

    output += rawText.slice(index, cursor + 1)
    cursor += 1
    while (/\s/.test(rawText[cursor] ?? '')) output += rawText[cursor++]
    const numberStart = cursor
    if (rawText[cursor] === '-') cursor += 1
    while (/\d/.test(rawText[cursor] ?? '')) cursor += 1
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
      output += `"${rawText.slice(numberStart, cursor)}"`
      index = cursor
    } else {
      index = numberStart
    }
  }

  let parsed
  try {
    parsed = JSON.parse(output)
  } catch (error) {
    throw new IlinkError(IlinkErrorCode.INVALID_RESPONSE, 'iLink returned invalid JSON', {
      cause: error,
    })
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new IlinkError(IlinkErrorCode.INVALID_RESPONSE, 'iLink returned a non-object JSON body')
  }
  return parsed
}

function ensureTrailingSlash(url) {
  return url.endsWith('/') ? url : `${url}/`
}

function resolveUrl(baseUrl, endpoint) {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw new IlinkError(IlinkErrorCode.INVALID_REQUEST, 'iLink baseUrl is required')
  }
  if (typeof endpoint !== 'string' || endpoint === '') {
    throw new IlinkError(IlinkErrorCode.INVALID_REQUEST, 'iLink endpoint is required')
  }
  try {
    return new URL(endpoint, ensureTrailingSlash(baseUrl.trim())).toString()
  } catch (error) {
    throw new IlinkError(IlinkErrorCode.INVALID_REQUEST, 'iLink baseUrl is not a valid URL', {
      cause: error,
    })
  }
}

function safePath(url) {
  try {
    return new URL(url).pathname
  } catch {
    return '<invalid-url>'
  }
}

function logDebug(logger, message, meta) {
  if (typeof logger !== 'function') return
  try {
    logger('debug', message, meta)
  } catch {
    /* logging must never break a request */
  }
}

function logWarn(logger, message, meta) {
  if (typeof logger !== 'function') return
  try {
    logger('warn', message, meta)
  } catch {
    /* logging must never break a request */
  }
}

/**
 * Perform one JSON request.
 *
 * @param {object} options
 * @param {Function} [options.fetch]
 * @param {string} options.baseUrl
 * @param {string} options.endpoint
 * @param {'GET'|'POST'} [options.method]
 * @param {object} [options.body] - already-built JSON body (incl. base_info)
 * @param {string} [options.token]
 * @param {string} [options.appId]
 * @param {string} [options.clientVersion]
 * @param {Function} [options.randomUint32] - deterministic test seam
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.logger]
 * @param {string} [options.label]
 * @returns {Promise<object>}
 */
export async function requestJson(options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new IlinkError(IlinkErrorCode.INVALID_REQUEST, 'no fetch implementation available')
  }
  const method = (options.method ?? 'POST').toUpperCase()
  const label = options.label ?? 'iLink request'
  const url = resolveUrl(options.baseUrl, options.endpoint)
  const path = safePath(url)
  const headers =
    method === 'GET'
      ? buildCommonHeaders(options)
      : buildHeaders(options)

  const controller = options.timeoutMs !== undefined ? new AbortController() : null
  const timeout =
    controller && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
      ? setTimeout(() => controller.abort(), options.timeoutMs)
      : null
  if (timeout && typeof timeout.unref === 'function') timeout.unref()
  const external = options.signal
  const onExternalAbort = () => controller?.abort()
  if (external) {
    if (external.aborted) {
      if (timeout) clearTimeout(timeout)
      throw new IlinkError(IlinkErrorCode.ABORTED, `${label} aborted`, { retryable: false })
    }
    external.addEventListener('abort', onExternalAbort, { once: true })
  }

  const requestSignal = controller ? controller.signal : external
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(requestSignal ? { signal: requestSignal } : {}),
    })
  } catch (error) {
    const mapped = mapFetchError(error, {
      aborted: Boolean(external?.aborted),
      label,
    })
    logWarn(options.logger, `${label} request failed`, {
      method,
      path,
      code: mapped.code,
    })
    throw mapped
  } finally {
    if (timeout) clearTimeout(timeout)
    if (external) external.removeEventListener('abort', onExternalAbort)
  }

  let rawText
  try {
    rawText = await response.text()
  } catch (error) {
    throw mapFetchError(error, {
      aborted: Boolean(external?.aborted),
      label,
    })
  }

  logDebug(options.logger, `${label} response`, {
    method,
    path,
    status: response.status,
  })

  if (response.ok && options.allowEmpty === true && rawText.trim() === '') {
    return {}
  }

  if (!response.ok) {
    let errorBody
    try {
      errorBody = rawText ? JSON.parse(rawText) : undefined
    } catch {
      errorBody = undefined
    }
    const mapped = mapHttpStatus(response.status, { body: errorBody, label })
    logWarn(options.logger, `${label} HTTP error`, {
      method,
      path,
      status: response.status,
      code: mapped.code,
    })
    throw mapped
  }

  return parseWeixinApiJson(rawText)
}
