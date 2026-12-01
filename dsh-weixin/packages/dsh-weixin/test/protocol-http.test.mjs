import assert from 'node:assert/strict'
import test from 'node:test'

import {
  IlinkError,
  assertIlinkResponse,
  buildBaseInfo,
  buildHeaders,
  encodeClientVersion,
  isStaleTokenError,
  mapFetchError,
  mapHttpStatus,
  parseWeixinApiJson,
  randomWechatUin,
  requestJson,
  sanitizeBotAgent,
} from '../src/protocol/index.mjs'
import {
  abortError,
  hangingFetch,
  jsonResponse,
  makeFetchSequence,
  makeLogger,
  readProtocolFixture,
  readProtocolFixtureJson,
  textResponse,
} from './protocol-helpers.mjs'

test('encodeClientVersion packs 0x00MMNNPP', () => {
  assert.equal(encodeClientVersion('2.4.10'), 132106)
  assert.equal(encodeClientVersion('1.0.11'), 65547)
  assert.equal(encodeClientVersion('0.0.0'), 0)
  assert.equal(encodeClientVersion('not-a-version'), 0)
})

test('X-WECHAT-UIN is base64 of the decimal uint32', () => {
  assert.equal(randomWechatUin(() => 42), Buffer.from('42', 'utf8').toString('base64'))
  assert.equal(
    randomWechatUin(() => 4294967295),
    Buffer.from('4294967295', 'utf8').toString('base64'),
  )
})

test('buildHeaders carries the fixed iLink headers and optional bearer token', () => {
  const headers = buildHeaders({
    token: 'fixture-token',
    clientVersion: '2.4.10',
    appId: 'bot',
    randomUint32: () => 7,
  })
  assert.equal(headers['Content-Type'], 'application/json')
  assert.equal(headers.AuthorizationType, 'ilink_bot_token')
  assert.equal(headers.Authorization, 'Bearer fixture-token')
  assert.equal(headers['iLink-App-Id'], 'bot')
  assert.equal(headers['iLink-App-ClientVersion'], '132106')
  assert.equal(headers['X-WECHAT-UIN'], Buffer.from('7', 'utf8').toString('base64'))

  const anonymous = buildHeaders({ clientVersion: '2.4.10', randomUint32: () => 8 })
  assert.equal('Authorization' in anonymous, false)
})

test('base_info and bot_agent sanitization', () => {
  const info = buildBaseInfo({ channelVersion: '2.4.10', botAgent: 'dsh-weixin/0.1.0 (test)' })
  assert.deepEqual(info, {
    channel_version: '2.4.10',
    bot_agent: 'dsh-weixin/0.1.0 (test)',
  })
  assert.deepEqual(buildBaseInfo({ channelVersion: '1.2.3', botAgent: null }), {
    channel_version: '1.2.3',
  })
  assert.equal(sanitizeBotAgent('contains spaces and 中文'), 'dsh-weixin/0.1.0')
  const long = sanitizeBotAgent(Array.from({ length: 40 }, () => 'a/1').join(' '))
  assert.ok(Buffer.byteLength(long, 'utf8') <= 256)
  assert.ok(long.startsWith('a/1 '))
})

test('parseWeixinApiJson preserves uint64 message ids as strings', async () => {
  const raw = await readProtocolFixture('getupdates.json')
  const parsed = parseWeixinApiJson(raw)
  assert.equal(parsed.ret, 0)
  assert.equal(parsed.msgs[0].message_id, '9007199254740993')
  assert.equal(parsed.msgs[0].item_list[0].text_item.text, '协议层 fixture 消息')

  assert.deepEqual(parseWeixinApiJson('{"ret":0,"message_id":123}'), {
    ret: 0,
    message_id: '123',
  })
  assert.throws(
    () => parseWeixinApiJson('not-json'),
    (error) => error instanceof IlinkError && error.code === 'INVALID_RESPONSE',
  )
  assert.throws(
    () => parseWeixinApiJson(''),
    (error) => error instanceof IlinkError && error.code === 'INVALID_RESPONSE',
  )
})

test('requestJson sends fixed headers and the caller body', async () => {
  const fetch = makeFetchSequence([jsonResponse({ ret: 0, ok: true })])
  const logger = makeLogger()
  const result = await requestJson({
    fetch,
    baseUrl: 'https://ilink.example.invalid',
    endpoint: 'ilink/bot/getupdates',
    method: 'POST',
    token: 'fixture-token',
    clientVersion: '2.4.10',
    randomUint32: () => 99,
    body: { get_updates_buf: 'cursor', base_info: { channel_version: '2.4.10' } },
    logger,
    label: 'fixtureRequest',
  })

  assert.deepEqual(result, { ret: 0, ok: true })
  assert.equal(fetch.calls.length, 1)
  const call = fetch.calls[0]
  assert.equal(call.url, 'https://ilink.example.invalid/ilink/bot/getupdates')
  assert.equal(call.method, 'POST')
  assert.equal(call.headers.Authorization, 'Bearer fixture-token')
  assert.equal(call.headers['iLink-App-ClientVersion'], '132106')
  assert.deepEqual(call.body, {
    get_updates_buf: 'cursor',
    base_info: { channel_version: '2.4.10' },
  })
  // Logs may carry method/path/status but never headers, tokens or bodies.
  const logged = JSON.stringify(logger.lines)
  assert.equal(logged.includes('fixture-token'), false)
  assert.equal(logged.includes('cursor'), false)
})

test('requestJson GET sends common headers without Authorization', async () => {
  const fetch = makeFetchSequence([jsonResponse({ status: 'wait' })])
  await requestJson({
    fetch,
    baseUrl: 'https://ilink.example.invalid',
    endpoint: 'ilink/bot/get_qrcode_status?qrcode=fixture',
    method: 'GET',
    token: 'fixture-token',
    clientVersion: '2.4.10',
    randomUint32: () => 1,
  })
  const { headers } = fetch.calls[0]
  assert.equal(headers['iLink-App-Id'], 'bot')
  assert.equal('Authorization' in headers, false)
  assert.equal('Content-Type' in headers, false)
})

test('HTTP and transport failures map to stable codes', async () => {
  const cases = [
    [textResponse('boom', { status: 500 }), 'HTTP_SERVER_ERROR', true],
    [textResponse('slow down', { status: 429 }), 'HTTP_RATE_LIMITED', true],
    [textResponse('no', { status: 401 }), 'AUTH_FAILED', false],
    [textResponse('bad', { status: 400 }), 'HTTP_CLIENT_ERROR', false],
    [textResponse('not-json', { status: 200 }), 'INVALID_RESPONSE', false],
  ]
  for (const [response, code, retryable] of cases) {
    const fetch = makeFetchSequence([response])
    await assert.rejects(
      requestJson({
        fetch,
        baseUrl: 'https://ilink.example.invalid',
        endpoint: 'ilink/bot/getconfig',
        body: {},
      }),
      (error) => error instanceof IlinkError && error.code === code && error.retryable === retryable,
    )
  }

  const staleBody = await readProtocolFixtureJson('errors.json')
  const staleFetch = makeFetchSequence([jsonResponse(staleBody.staleToken, { status: 500 })])
  await assert.rejects(
    requestJson({
      fetch: staleFetch,
      baseUrl: 'https://ilink.example.invalid',
      endpoint: 'ilink/bot/getupdates',
      body: {},
    }),
    (error) => error instanceof IlinkError && error.code === 'STALE_TOKEN',
  )

  await assert.rejects(
    requestJson({
      fetch: async () => {
        throw new Error('ECONNRESET')
      },
      baseUrl: 'https://ilink.example.invalid',
      endpoint: 'ilink/bot/getupdates',
      body: {},
    }),
    (error) => error instanceof IlinkError && error.code === 'NETWORK_ERROR',
  )
})

test('requestJson timeout and external abort are distinguished', async () => {
  await assert.rejects(
    requestJson({
      fetch: hangingFetch(),
      baseUrl: 'https://ilink.example.invalid',
      endpoint: 'ilink/bot/getupdates',
      body: {},
      timeoutMs: 5,
    }),
    (error) => error instanceof IlinkError && error.code === 'TIMEOUT' && error.retryable,
  )

  const controller = new AbortController()
  const pending = requestJson({
    fetch: hangingFetch(),
    baseUrl: 'https://ilink.example.invalid',
    endpoint: 'ilink/bot/getupdates',
    body: {},
    timeoutMs: 5_000,
    signal: controller.signal,
  })
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(
    pending,
    (error) => error instanceof IlinkError && error.code === 'ABORTED',
  )
})

test('assertIlinkResponse maps ret/errcode and marks stale tokens', async () => {
  const errors = await readProtocolFixtureJson('errors.json')
  assert.equal(assertIlinkResponse({ ret: 0 }).ret, 0)
  assert.throws(
    () => assertIlinkResponse(errors.staleToken, 'getUpdates'),
    (error) =>
      error instanceof IlinkError &&
      error.code === 'STALE_TOKEN' &&
      error.ret === -14 &&
      isStaleTokenError(error),
  )
  assert.throws(
    () => assertIlinkResponse(errors.authFailed, 'sendMessage'),
    (error) => error instanceof IlinkError && error.code === 'AUTH_FAILED',
  )
  assert.throws(
    () => assertIlinkResponse(errors.generic, 'sendMessage'),
    (error) => error instanceof IlinkError && error.code === 'API_ERROR',
  )
  assert.throws(
    () => assertIlinkResponse(null, 'sendMessage'),
    (error) => error instanceof IlinkError && error.code === 'INVALID_RESPONSE',
  )
})

test('mapHttpStatus / mapFetchError used directly keep their contracts', () => {
  assert.equal(mapHttpStatus(503).retryable, true)
  assert.equal(mapHttpStatus(403).code, 'AUTH_FAILED')
  assert.equal(mapFetchError(abortError()).code, 'TIMEOUT')
  assert.equal(mapFetchError(abortError(), { aborted: true }).code, 'ABORTED')
})
