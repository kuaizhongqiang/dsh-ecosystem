/**
 * URL helpers: REST and stream endpoints derived from the advertised base URL.
 *
 * `https://host/prefix` → REST `https://host/prefix/api/...`,
 * stream `wss://host/prefix/api/remote.mux`. A reverse proxy that strips a
 * mount prefix must keep both paths consistent (design §3.4.1).
 */

/**
 * Drop trailing slashes.
 * @param baseUrl - advertised base URL.
 * @returns base URL without a trailing slash.
 */
export function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '')
}

/**
 * One unary RPC endpoint.
 * @param baseUrl - advertised base URL.
 * @param namespace - Remote namespace (`session`, `$events`, …).
 * @param method - method name (`list`, `create`, …).
 * @returns absolute URL.
 */
export function apiUrl(baseUrl: string, namespace: string, method: string): string {
  return trimBase(baseUrl) + '/api/' + namespace + '/' + method
}

/**
 * Stream mux WebSocket URL.
 * @param baseUrl - advertised base URL.
 * @returns `wss://…/api/remote.mux` (or `ws://` for a loopback http base).
 */
export function muxUrl(baseUrl: string): string {
  const base: string = trimBase(baseUrl)
  let scheme: string = 'wss://'
  let rest: string = base
  if (base.startsWith('https://')) {
    rest = base.substring('https://'.length)
  } else if (base.startsWith('http://')) {
    scheme = 'ws://'
    rest = base.substring('http://'.length)
  }
  return scheme + rest + '/api/remote.mux'
}

/**
 * Authority (`host[:port]`) of a base URL; used for the browser-trust Origin.
 * @param baseUrl - advertised base URL.
 * @returns authority text without a scheme or path.
 */
export function authorityOf(baseUrl: string): string {
  let rest: string = trimBase(baseUrl)
  if (rest.startsWith('https://')) {
    rest = rest.substring('https://'.length)
  } else if (rest.startsWith('http://')) {
    rest = rest.substring('http://'.length)
  }
  const slash: number = rest.indexOf('/')
  return slash >= 0 ? rest.substring(0, slash) : rest
}
