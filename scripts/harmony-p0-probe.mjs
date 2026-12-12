/**
 * HarmonyOS 直连 dsh —— P0 服务端链路探针（issue #104）
 *
 * 验证 docs/HARMONY-DIRECT-DESIGN.md §3.4.5 / §5.2 里 App 侧要走的每一环，
 * 用 Node 代替手机先跑一遍，给 App 侧一份「期望值」清单。
 *
 * 环境变量：
 *   HARMONY_BASE      公网入口（必填，如 https://dsh.example.com）
 *   DSH_LAUNCH_TOKEN  dsh 启动凭据（从 journalctl 取出，不落盘、不打印）
 *   DSH_HARNESS_DIR   dsh 工作树（提供 node_modules/ws），可选
 *   PROBE_OUT         结果 JSON 路径，默认 ./harmony-p0-probe-result.json
 *
 * 仅供联调取证手动运行，不参与 CI。
 * 输出：脱敏结果 JSON（无 cookie 值 / 无 token / 无 Authorization / Set-Cookie 原文）。
 * 单步失败不会中断整体；每个 HTTP 请求带重试，适配 Cloudflare 隧道的偶发抖动。
 */

import { createHash } from 'node:crypto'
import https from 'node:https'
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** `ws` 不在本仓依赖里：优先用当前工作树，其次用 DSH_HARNESS_DIR 指到带 node_modules/ws 的地方。 */
function loadWebSocket() {
  const candidates = [import.meta.url]
  if (process.env.DSH_HARNESS_DIR) candidates.push(join(process.env.DSH_HARNESS_DIR, 'package.json'))
  for (const base of candidates) {
    try {
      return createRequire(base)('ws')
    } catch {
      // try next candidate
    }
  }
  console.error('缺少 ws 模块：请设置 DSH_HARNESS_DIR 指向含 node_modules/ws 的 dsh 工作树')
  process.exit(2)
}

const WebSocket = loadWebSocket()

const BASE = process.env.HARMONY_BASE ?? ''
const TOKEN = process.env.DSH_LAUNCH_TOKEN ?? ''
const OUT = process.env.PROBE_OUT ?? join(process.cwd(), 'harmony-p0-probe-result.json')

if (!BASE) {
  console.error('missing HARMONY_BASE (e.g. https://dsh.example.com)')
  process.exit(2)
}
if (!TOKEN) {
  console.error('missing DSH_LAUNCH_TOKEN')
  process.exit(2)
}

const base = new URL(BASE)
const HOSTNAME = base.hostname
const AUTHORITY = base.host
const ORIGIN = `${base.protocol}//${base.host}`
const WSS_URL = `wss://${base.host}/api/remote.mux`

const sha256 = (text) => createHash('sha256').update(text).digest()
const b64url = (buf) => buf.toString('base64url')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const results = { startedAt: new Date().toISOString(), base: BASE, node: process.version, checks: [] }
const started = Date.now()
let passed = 0
let failed = 0

function check(name, expected, actual, extra = {}) {
  const ok = String(expected) === String(actual)
  if (ok) passed += 1
  else failed += 1
  results.checks.push({ name, expected, actual, ok, ...extra })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  expected=${expected} actual=${actual}`)
  return ok
}

function note(name, detail) {
  results.checks.push({ name, ok: true, note: true, detail })
  console.log(`INFO  ${name}  ${detail}`)
}

function fail(name, error) {
  failed += 1
  results.checks.push({ name, ok: false, error: String(error?.message ?? error) })
  console.log(`FAIL  ${name}  error=${String(error?.message ?? error)}`)
}

/** One raw HTTPS request so Host/Origin can be set exactly like the App would. */
function rawRequestOnce({ method = 'GET', path = '/', headers = {}, body = undefined, timeout = 45000 }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: HOSTNAME,
      port: base.port || 443,
      method,
      path,
      servername: HOSTNAME,
      headers,
      timeout,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function rawRequest(options, attempts = 4) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const t0 = Date.now()
      const res = await rawRequestOnce(options)
      res.rttMs = Date.now() - t0
      res.attempt = attempt
      return res
    } catch (error) {
      lastError = error
      if (attempt < attempts) await sleep(1000 * attempt)
    }
  }
  throw lastError
}

function parseSetCookie(headerValue) {
  const list = Array.isArray(headerValue) ? headerValue : [headerValue]
  const raw = list.filter(Boolean)[0]
  if (!raw) return null
  const [pair, ...attrs] = raw.split(';').map((part) => part.trim())
  const at = pair.indexOf('=')
  const name = at === -1 ? pair : pair.slice(0, at)
  const value = at === -1 ? '' : pair.slice(at + 1)
  const lower = attrs.map((a) => a.toLowerCase())
  return {
    raw,
    name,
    valueLength: value.length,
    httpOnly: lower.includes('httponly'),
    secure: lower.includes('secure'),
    sameSite: attrs.find((a) => /^samesite=/i.test(a)) ?? '(none)',
    path: attrs.find((a) => /^path=/i.test(a)) ?? '(none)',
    domain: attrs.find((a) => /^domain=/i.test(a)) ?? '(none: host-only)',
    maxAge: attrs.find((a) => /^max-age=/i.test(a)) ?? '(none)',
  }
}

/** Open one mux socket and collect what the App would need to observe. */
function openWs(label, cookiePair, timeoutMs = 25000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const events = { label, pings: [], messages: [], close: null, httpStatus: null, opened: false, error: null }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve({ ws, events })
    }
    let ws
    try {
      ws = new WebSocket(WSS_URL, {
        headers: { cookie: cookiePair, origin: ORIGIN, host: AUTHORITY },
        handshakeTimeout: timeoutMs,
      })
    } catch (error) {
      events.error = String(error)
      resolve({ ws: null, events })
      return
    }
    ws.on('upgrade', (res) => {
      events.httpStatus = res.statusCode
      events.upgradeHeaders = { upgrade: res.headers.upgrade, connection: res.headers.connection }
    })
    ws.on('open', () => {
      events.opened = true
      events.openAfterMs = Date.now() - t0
      finish()
    })
    ws.on('ping', () => events.pings.push(Date.now() - t0))
    ws.on('message', (data) => events.messages.push({ at: Date.now() - t0, text: String(data).slice(0, 200) }))
    ws.on('close', (code, reason) => {
      events.close = { code, reason: String(reason).slice(0, 80), afterMs: Date.now() - t0 }
      finish()
    })
    ws.on('error', (error) => {
      events.error = String(error?.message ?? error)
    })
    ws.on('unexpected-response', (_req, res) => {
      events.httpStatus = res.statusCode
      res.upgrade = false
      res.resume()
      events.close = { code: null, reason: 'unexpected-response', afterMs: Date.now() - t0 }
      finish()
    })
    setTimeout(() => {
      if (!settled) {
        events.error = events.error ?? 'handshake timeout'
        finish()
      }
    }, timeoutMs)
  })
}

const listBody = JSON.stringify({
  type: 'client-request',
  rpcId: 'harmony-p0-list-1',
  method: 'session/list',
  payload: { args: { _request: {} } },
})

async function main() {
  // ── E1 无凭据访问根路径 ────────────────────────────────────────────────
  try {
    const res = await rawRequest({ path: '/' })
    check('E1 GET / 无 token → 401', 401, res.status, { rttMs: res.rttMs, attempt: res.attempt })
    note('E1b 入口响应头', `server=${res.headers.server ?? '-'} cf-ray=${res.headers['cf-ray'] ? 'yes' : 'no'}`)
  } catch (error) {
    fail('E1 GET / 无 token → 401', error)
  }

  // ── E2 token→cookie 交换 ──────────────────────────────────────────────
  let cookiePair = ''
  try {
    const res = await rawRequest({ path: `/?token=${encodeURIComponent(TOKEN)}` })
    check('E2 GET /?token → 303', 303, res.status, { rttMs: res.rttMs, attempt: res.attempt })
    const parsed = parseSetCookie(res.headers['set-cookie'])
    if (!parsed) {
      check('E2b Set-Cookie 存在', 'yes', 'no')
    } else {
      const expectedName = `dsh-auth-${b64url(sha256(AUTHORITY))}`
      check('E2b cookie 名 = dsh-auth-base64url(sha256(authority))', expectedName.slice(0, 18) + '…', parsed.name.slice(0, 18) + '…')
      results.cookieNameFormulaMatches = parsed.name === expectedName
      results.cookieNameLength = parsed.name.length
      results.cookieAttrs = {
        httpOnly: parsed.httpOnly,
        secure: parsed.secure,
        sameSite: parsed.sameSite,
        path: parsed.path,
        domain: parsed.domain,
        maxAge: parsed.maxAge,
      }
      note('E2c cookie 属性', `HttpOnly=${parsed.httpOnly} Secure=${parsed.secure} ${parsed.sameSite} ${parsed.path} domain=${parsed.domain} ${parsed.maxAge}`)
      note('E2d Location', String(res.headers.location ?? '(none)'))
      note('E2e accept-ch', String(res.headers['accept-ch'] ?? '(none)').slice(0, 90))
      cookiePair = parsed.raw.split(';')[0].trim()
    }
  } catch (error) {
    fail('E2 GET /?token → 303', error)
  }

  const apiHeaders = {
    host: AUTHORITY,
    origin: ORIGIN,
    cookie: cookiePair,
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(listBody),
  }

  // ── E3 带 cookie 调 /api/session/list ─────────────────────────────────
  try {
    const res = await rawRequest({ method: 'POST', path: '/api/session/list', headers: apiHeaders, body: listBody })
    check('E3 POST /api/session/list → 200', 200, res.status, { rttMs: res.rttMs, attempt: res.attempt })
    const json = JSON.parse(res.body)
    const itemCount = Array.isArray(json.result?.value?.items) ? json.result.value.items.length : null
    const error = json.result?.error
    results.sessionList = {
      type: json.type,
      rpcId: json.rpcId,
      ok: json.result?.ok,
      itemCount,
      rttMs: res.rttMs,
      error: error ? { code: error.code, message: error.message } : undefined,
    }
    note('E3b 响应 envelope', `type=${json.type} rpcId=${json.rpcId} ok=${json.result?.ok} items=${itemCount} rtt=${res.rttMs}ms`)
    if (error) note('E3c 错误详情', JSON.stringify({ code: error.code, message: String(error.message).slice(0, 160) }))
    check('E3d session/list 业务成功(ok=true)', 'true', String(json.result?.ok))
  } catch (error) {
    fail('E3 POST /api/session/list → 200', error)
  }

  // ── E4 无 cookie 调 /api ──────────────────────────────────────────────
  try {
    const res = await rawRequest({
      method: 'POST',
      path: '/api/session/list',
      headers: {
        host: AUTHORITY,
        origin: ORIGIN,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(listBody),
      },
      body: listBody,
    })
    check('E4 POST /api 无 cookie → 401', 401, res.status)
  } catch (error) {
    fail('E4 POST /api 无 cookie → 401', error)
  }

  // ── E5 非信任 Host ────────────────────────────────────────────────────
  try {
    const res = await rawRequest({
      method: 'POST',
      path: '/api/session/list',
      headers: { ...apiHeaders, host: 'attacker.invalid' },
      body: listBody,
    })
    check('E5 非信任 Host → 403', 403, res.status)
  } catch (error) {
    fail('E5 非信任 Host → 403', error)
  }

  // ── E6 跨站 Origin ────────────────────────────────────────────────────
  try {
    const res = await rawRequest({
      method: 'POST',
      path: '/api/session/list',
      headers: { ...apiHeaders, origin: 'https://attacker.invalid' },
      body: listBody,
    })
    check('E6 跨站 Origin → 403', 403, res.status)
  } catch (error) {
    fail('E6 跨站 Origin → 403', error)
  }

  // ── E7 WSS 升级 + Ping + open 帧 ─────────────────────────────────────
  let a = null
  const attempts = []
  try {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      a = await openWs(`A#${attempt}`, cookiePair)
      attempts.push({ attempt, opened: a.ws?.readyState === WebSocket.OPEN, httpStatus: a.events.httpStatus, error: a.events.error })
      if (a.ws?.readyState === WebSocket.OPEN) break
      try { if (a.ws) a.ws.terminate() } catch {}
      await sleep(1500)
    }
    results.wssAttempts = attempts
    if (a.ws?.readyState === WebSocket.OPEN) {
      check('E7 WSS /api/remote.mux 握手 → 101', 101, a.events.httpStatus)
      results.wssOpenAfterMs = a.events.openAfterMs
      note('E7b WSS URL', WSS_URL + '（不带 token query）')
      for (let waited = 0; waited < 8000 && a.events.pings.length === 0; waited += 250) await sleep(250)
      results.firstPingAfterMs = a.events.pings[0] ?? null
      note('E7c 首个 server Ping 距握手(ms)', a.events.pings.length ? String(a.events.pings[0]) : '8s 内未收到')
      await sleep(3000)
      note('E7c2 累计收到 Ping 次数', String(a.events.pings.length))
      const frame = JSON.stringify({ type: 'open', streamId: 'harmony-p0-stream-1', endpoint: '$events', payload: { args: {} } })
      const rtt0 = Date.now()
      a.ws.send(frame)
      await sleep(3000)
      const ready = a.events.messages.find((m) => m.text.includes('"type":"ready"'))
      check('E7d mux open $events 帧收到 downlink ready', 'yes', ready ? 'yes' : 'no')
      if (ready) {
        results.muxReadyRttMs = Date.now() - rtt0
        note('E7e ready 帧片段', ready.text.slice(0, 140))
      } else if (a.events.messages.length) {
        note('E7e 收到其它帧', a.events.messages.map((m) => m.text).join(' | ').slice(0, 240))
      }
    } else {
      check('E7 WSS /api/remote.mux 握手 → 101', 101, a.events.httpStatus ?? a.events.error ?? 'no-open')
    }

    // ── E9 同 cookie 二次占用（设计说 409）────────────────────────────
    if (a.ws?.readyState === WebSocket.OPEN) {
      const c = await openWs('C', cookiePair)
      const actual = c.events.httpStatus ?? c.events.error ?? 'no-open'
      check('E9 同 cookie 并发第二个 mux → 409（设计 §3.4.3）', 409, actual)
      if (String(actual) === '101') {
        note('E9b 与设计不符', '该 dsh commit 允许同 cookie 多 socket（源码已无 409 分支），App 侧不应把 409 当重连触发条件')
      }
      try { if (c.ws) c.ws.terminate() } catch {}
    } else {
      note('E9 跳过', 'A 未处于 OPEN 状态')
    }
  } catch (error) {
    fail('E7 WSS 链路', error)
  }

  try { if (a?.ws?.readyState === WebSocket.OPEN) a.ws.close(1000) } catch {}
  await sleep(1500)

  // ── E8 二进制帧 → close 1003 ─────────────────────────────────────────
  try {
    let b = null
    const binaryAttempts = []
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      b = await openWs(`B#${attempt}`, cookiePair)
      binaryAttempts.push({ attempt, opened: b.ws?.readyState === WebSocket.OPEN, httpStatus: b.events.httpStatus, error: b.events.error })
      if (b.ws?.readyState === WebSocket.OPEN) break
      try { if (b.ws) b.ws.terminate() } catch {}
      await sleep(1500)
    }
    results.binaryAttempts = binaryAttempts
    if (b.ws?.readyState === WebSocket.OPEN) {
      b.ws.send(Buffer.from([0x00, 0x01, 0x02]))
      for (let waited = 0; waited < 10000 && !b.events.close; waited += 500) await sleep(500)
      check('E8 发送二进制帧 → close 1003', 1003, b.events.close?.code ?? (b.events.error ? `error:${b.events.error}` : 'no-close'))
      results.binaryCloseEvents = {
        close: b.events.close,
        pings: b.events.pings.length,
        openAfterMs: b.events.openAfterMs,
      }
      if (b.events.close) note('E8b close 详情', JSON.stringify(b.events.close))
    } else {
      check('E8 发送二进制帧 → close 1003', 1003, b.events.httpStatus ?? b.events.error ?? 'no-open')
    }
  } catch (error) {
    fail('E8 发送二进制帧 → close 1003', error)
  }

  results.finishedAt = new Date().toISOString()
  results.elapsedMs = Date.now() - started
  results.passed = passed
  results.failed = failed
  writeFileSync(OUT, `${JSON.stringify(results, null, 2)}\n`, 'utf8')
  console.log(`\n${passed} passed, ${failed} failed, elapsed ${results.elapsedMs}ms`)
  console.log(`result: ${OUT}`)
  process.exit(0)
}

main().catch((error) => {
  console.error('probe crashed:', error)
  try { writeFileSync(OUT, `${JSON.stringify(results, null, 2)}\n`, 'utf8') } catch {}
  process.exit(3)
})
