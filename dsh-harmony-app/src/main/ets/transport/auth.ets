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

import { authorityOf } from './urls'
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
  const url: string = baseUrl + '/?token=' + token
  const request: http.HttpRequest = http.createHttp()
  const header: JsonHeaders = { Accept: 'text/html', Origin: origin }
  try {
    const response: http.HttpResponse = await request.request(url, {
      method: http.RequestMethod.GET,
      header: header,
      maxRedirects: 0,
      connectTimeout: 15000,
      readTimeout: 20000,
      expectDataType: http.HttpDataType.STRING,
    })
    const status: number = response.responseCode as number
    if (status === 401) {
      return failed(status, 'TOKEN_REJECTED')
    }
    if (status === 403) {
      return failed(status, 'TRUST_FENCE')
    }
    if (status !== 303 && status !== 302 && status !== 200 && status !== 204) {
      Logger.warn('cookie exchange returned an unexpected status: ' + status)
      return failed(status, 'UNEXPECTED_STATUS')
    }
    const pair: string = extractCookiePair(response.cookies)
    if (pair.length === 0) {
      return failed(status, 'NO_COOKIE')
    }
    const ok: ExchangeResult = { ok: true, cookie: pair, httpStatus: status, error: '' }
    return ok
  } catch (error) {
    Logger.warn('cookie exchange failed: ' + redact(String(error)))
    return failed(0, 'NETWORK')
  } finally {
    request.destroy()
  }
}
