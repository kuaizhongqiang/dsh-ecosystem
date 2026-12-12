/**
 * Launch-token → session-cookie exchange (design §3.4.2, §5.2).
 *
 * `GET /?token=<launch-token>` answers 303 with `Set-Cookie`; the cookie is
 * `dsh-auth-<sha256(authority)>`, host-only, `Path=/`, `HttpOnly`,
 * `SameSite=Strict`, `Secure` over HTTPS, valid ~30 days and reused across dsh
 * restarts (the signing secret is persisted by dsh).
 *
 * Redirects are disabled (`maxRedirects: 0`) so the 303 itself is observable
 * instead of being followed to the index page. The app persists only the
 * returned cookie pair, never the launch token.
 */

import http from '@ohos.net.http'
import { BusinessError } from '@kit.BasicServicesKit'

import { authorityOf, trimBase } from './urls'
import { ExchangeResult } from './contracts'
import { Logger, redact } from '../util/redact'

interface JsonHeaders {
  Accept: string
  Origin: string
}

function failed(httpStatus: number, error: string): ExchangeResult {
  const result: ExchangeResult = {
    ok: false,
    cookie: '',
    httpStatus: httpStatus,
    error: error,
  }
  return result
}

/**
 * Flatten one header value that may arrive as a string or a string array
 * (`set-cookie` is an array once a hop emits more than one cookie).
 * @param value - raw header value from the http module.
 * @returns the joined header text, or an empty string.
 */
function headerText(value: Object | undefined): string {
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value)) {
    const list: string[] = value as string[]
    let out: string = ''
    for (let index = 0; index < list.length; index++) {
      out = out.length === 0 ? list[index] : out + '; ' + list[index]
    }
    return out
  }
  return ''
}

/**
 * Extract the dsh cookie pair from a Set-Cookie header value.
 * @param cookies - header value as returned by the http module.
 * @returns `name=value` or an empty string.
 */
export function extractCookiePair(cookies: string): string {
  const text: string = cookies.trim()
  if (text.length === 0) {
    return ''
  }
  const parts: string[] = text.split(';')
  for (let index = 0; index < parts.length; index++) {
    const part: string = parts[index].trim()
    if (part.startsWith('dsh-auth-')) {
      return part
    }
  }
  return ''
}

/**
 * Exchange the launch token for the persistent dsh session cookie.
 * @param baseUrl - advertised base URL of the dsh deployment.
 * @param token - launch token from the pairing link.
 * @returns the cookie pair on success.
 */
export async function exchangeToken(baseUrl: string, token: string): Promise<ExchangeResult> {
  const origin: string = 'https://' + authorityOf(baseUrl)
  const url: string = trimBase(baseUrl) + '/?token=' + token
  const request: http.HttpRequest = http.createHttp()
  const header: JsonHeaders = { Accept: 'text/html', Origin: origin }
  // The 303 to `./` must not be followed blindly; the cookie lives on that
  // redirect. `@ohos.net.http` refuses `maxRedirects: 0` (error 2300047), so
  // capture `set-cookie` from the header event instead and let the redirects
  // run to completion.
  let captured: string = ''
  request.on('headersReceive', (received: Object) => {
    const headers: Record<string, Object> = received as Record<string, Object>
    const value: string = headerText(headers['set-cookie'] ?? headers['Set-Cookie'])
    if (value.length > 0) {
      captured = value
    }
  })
  try {
    const response: http.HttpResponse = await request.request(url, {
      method: http.RequestMethod.GET,
      header: header,
      connectTimeout: 15000,
      readTimeout: 20000,
      expectDataType: http.HttpDataType.STRING,
    })
    const status: number = response.responseCode as number
    const cookies: string = captured.length > 0 ? captured : response.cookies
    const pair: string = extractCookiePair(cookies)
    if (pair.length === 0) {
      if (status === 401) {
        return failed(status, 'TOKEN_REJECTED')
      }
      if (status === 403) {
        return failed(status, 'TRUST_FENCE')
      }
      Logger.warn('cookie exchange returned status ' + status + ' without a dsh cookie')
      return failed(status, 'NO_COOKIE')
    }
    const ok: ExchangeResult = { ok: true, cookie: pair, httpStatus: status, error: '' }
    return ok
  } catch (error) {
    const err: BusinessError = error as BusinessError
    Logger.warn('cookie exchange failed: code=' + String(err.code) + ' message=' + redact(String(err.message)))
    return failed(0, 'NETWORK')
  } finally {
    request.destroy()
  }
}
