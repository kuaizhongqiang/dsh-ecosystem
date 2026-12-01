/** Shared fakes for protocol tests. No network, no real secrets. */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PROTOCOL_FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'protocol',
)
export const INBOUND_FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

export async function readProtocolFixture(name) {
  return readFile(join(PROTOCOL_FIXTURE_DIR, name), 'utf8')
}

export async function readProtocolFixtureJson(name) {
  return JSON.parse(await readProtocolFixture(name))
}

export async function readInboundFixture(name) {
  return readFile(join(INBOUND_FIXTURE_DIR, name))
}

export function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(typeof value === 'string' ? value : JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

export function textResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(value, { status, headers })
}

export function makeLogger() {
  const lines = []
  const logger = (level, message, meta) => {
    lines.push({ level, message, meta })
  }
  logger.lines = lines
  return logger
}

export function makeNoWaitSleep() {
  const calls = []
  const sleep = async (ms, signal) => {
    if (signal?.aborted) {
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
    }
    calls.push(ms)
  }
  sleep.calls = calls
  return sleep
}

/** Fetch stub backed by an ordered list of responses; the last one repeats. */
export function makeFetchSequence(responses) {
  const calls = []
  let index = 0
  const fetch = async (url, init = {}) => {
    const entry = responses[Math.min(index, responses.length - 1)]
    index += 1
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
      signal: init.signal,
    })
    if (typeof entry === 'function') return entry(String(url), init)
    if (entry instanceof Error) throw entry
    return entry
  }
  fetch.calls = calls
  return fetch
}

/**
 * QR flow fetch stub: routes get_bot_qrcode and get_qrcode_status.
 * `statuses` is consumed in order (last repeats); `qrCodes` supplies the
 * successive QR payloads (last repeats).
 */
export function makeQrFetch({ qrCodes, statuses }) {
  const calls = []
  let qrIndex = 0
  let statusIndex = 0
  const fetch = async (url, init = {}) => {
    const target = String(url)
    calls.push({
      url: target,
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    })
    if (target.includes('get_bot_qrcode')) {
      const payload = qrCodes[Math.min(qrIndex, qrCodes.length - 1)]
      qrIndex += 1
      return jsonResponse(payload)
    }
    if (target.includes('get_qrcode_status')) {
      const payload = statuses[Math.min(statusIndex, statuses.length - 1)]
      statusIndex += 1
      return typeof payload === 'function' ? payload(target) : jsonResponse(payload)
    }
    throw new Error(`unexpected fetch: ${target}`)
  }
  fetch.calls = calls
  fetch.qrCalls = () => calls.filter((call) => call.url.includes('get_bot_qrcode'))
  fetch.statusCalls = () => calls.filter((call) => call.url.includes('get_qrcode_status'))
  return fetch
}

export function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/** Fetch stub that never resolves until its signal aborts. */
export function hangingFetch() {
  return (url, init = {}) =>
    new Promise((resolve, reject) => {
      const signal = init.signal
      if (!signal) return
      if (signal.aborted) {
        reject(abortError())
        return
      }
      signal.addEventListener(
        'abort',
        () => {
          reject(abortError())
        },
        { once: true },
      )
    })
}
