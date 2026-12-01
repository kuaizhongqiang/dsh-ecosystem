import assert from 'node:assert/strict'
import test from 'node:test'

import { IlinkError, createIlinkApi } from '../src/protocol/index.mjs'
import {
  hangingFetch,
  jsonResponse,
  makeFetchSequence,
  makeLogger,
  readProtocolFixture,
  readProtocolFixtureJson,
  textResponse,
} from './protocol-helpers.mjs'

const BASE_URL = 'https://ilink.example.invalid'
const ACCOUNT = {
  id: 'acct-1',
  baseUrl: BASE_URL,
  token: 'fixture-token',
  channelVersion: '2.4.10',
  owner: 'fixture-owner@im.wechat',
}

async function rawFixtureResponse(name) {
  return textResponse(await readProtocolFixture(name), {
    headers: { 'content-type': 'application/json' },
  })
}

test('getUpdates sends the cursor and parses the fixture response', async () => {
  const fetch = makeFetchSequence([await rawFixtureResponse('getupdates.json')])
  const api = createIlinkApi({ fetch, baseUrl: BASE_URL, token: ACCOUNT.token })
  const response = await api.getUpdates({ account: ACCOUNT, cursor: 'cursor-before' })

  assert.equal(response.ret, 0)
  assert.equal(response.get_updates_buf, 'fixture-cursor-next')
  assert.equal(response.msgs[0].message_id, '9007199254740993')
  const call = fetch.calls[0]
  assert.equal(call.url, `${BASE_URL}/ilink/bot/getupdates`)
  assert.equal(call.headers.Authorization, 'Bearer fixture-token')
  assert.deepEqual(call.body, {
    get_updates_buf: 'cursor-before',
    base_info: { channel_version: '2.4.10', bot_agent: 'dsh-weixin/0.1.0' },
  })
})

test('getUpdates treats a long-poll timeout as an empty batch', async () => {
  const api = createIlinkApi({
    fetch: hangingFetch(),
    baseUrl: BASE_URL,
    token: ACCOUNT.token,
    longPollTimeoutMs: 5,
  })
  const response = await api.getUpdates({ account: ACCOUNT, cursor: 'keep-me' })
  assert.deepEqual(response, { ret: 0, msgs: [], get_updates_buf: 'keep-me' })
})

test('getUpdates rethrows an external abort', async () => {
  const api = createIlinkApi({
    fetch: hangingFetch(),
    baseUrl: BASE_URL,
    token: ACCOUNT.token,
    longPollTimeoutMs: 5_000,
  })
  const controller = new AbortController()
  const pending = api.getUpdates({ account: ACCOUNT, cursor: 'c', signal: controller.signal })
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(
    pending,
    (error) => error instanceof IlinkError && error.code === 'ABORTED',
  )
})

test('getUpdates maps a -14 server response to STALE_TOKEN', async () => {
  const errors = await readProtocolFixtureJson('errors.json')
  const api = createIlinkApi({
    fetch: makeFetchSequence([jsonResponse(errors.staleToken)]),
    baseUrl: BASE_URL,
    token: ACCOUNT.token,
  })
  await assert.rejects(
    api.getUpdates({ account: ACCOUNT, cursor: '' }),
    (error) => error instanceof IlinkError && error.code === 'STALE_TOKEN' && error.ret === -14,
  )
})

test('sendMessage keeps a caller-provided base_info and parses message_id', async () => {
  const fetch = makeFetchSequence([await rawFixtureResponse('sendmessage.json')])
  const logger = makeLogger()
  const api = createIlinkApi({ fetch, baseUrl: BASE_URL, token: ACCOUNT.token, logger })
  const body = {
    msg: {
      from_user_id: '',
      to_user_id: 'fixture-user@im.wechat',
      client_id: 'fixture-client-id',
      message_type: 2,
      message_state: 2,
      context_token: 'fixture-context-token',
      item_list: [{ type: 1, text_item: { text: 'hello' } }],
    },
    base_info: { channel_version: '9.9.9' },
  }
  const response = await api.sendMessage({ account: ACCOUNT, body })
  assert.equal(response.message_id, '9007199254740995')
  assert.equal(response.context_token, 'fixture-context-token-next')
  assert.deepEqual(fetch.calls[0].body, body)
  assert.equal(JSON.stringify(logger.lines).includes('fixture-context-token'), false)
})

test('sendMessage adds base_info when the caller omitted it', async () => {
  const fetch = makeFetchSequence([jsonResponse({ ret: 0, message_id: '1' })])
  const api = createIlinkApi({ fetch, baseUrl: BASE_URL, token: ACCOUNT.token })
  await api.sendMessage({ account: ACCOUNT, body: { msg: { to_user_id: 'peer' } } })
  assert.deepEqual(fetch.calls[0].body.base_info, {
    channel_version: '2.4.10',
    bot_agent: 'dsh-weixin/0.1.0',
  })
})

test('sendMessage tolerates an empty 200 body (progress items)', async () => {
  const fetch = makeFetchSequence([textResponse('', { headers: { 'content-type': 'application/json' } })])
  const api = createIlinkApi({ fetch, baseUrl: BASE_URL, token: ACCOUNT.token })
  const response = await api.sendMessage({
    account: ACCOUNT,
    body: { msg: { to_user_id: 'peer', item_list: [{ type: 11 }] } },
  })
  assert.deepEqual(response, {})
})

test('getUploadUrl forwards the upload request fields', async () => {
  const fetch = makeFetchSequence([await rawFixtureResponse('getuploadurl.json')])
  const api = createIlinkApi({ fetch, baseUrl: BASE_URL, token: ACCOUNT.token })
  const response = await api.getUploadUrl({
    account: ACCOUNT,
    filekey: 'fixture-filekey',
    media_type: 1,
    to_user_id: 'fixture-user@im.wechat',
    rawsize: 53,
    rawfilemd5: 'fixture-md5',
    filesize: 64,
    no_need_thumb: true,
    aeskey: '00112233445566778899aabbccddeeff',
  })
  assert.match(response.upload_full_url, /^https:\/\/novac2c\.cdn\.weixin\.qq\.com\//)
  assert.deepEqual(fetch.calls[0].body, {
    filekey: 'fixture-filekey',
    media_type: 1,
    to_user_id: 'fixture-user@im.wechat',
    rawsize: 53,
    rawfilemd5: 'fixture-md5',
    filesize: 64,
    no_need_thumb: true,
    aeskey: '00112233445566778899aabbccddeeff',
    base_info: { channel_version: '2.4.10', bot_agent: 'dsh-weixin/0.1.0' },
  })
})

test('sendTyping fetches and caches the typing ticket per peer', async () => {
  const calls = []
  const config = await readProtocolFixtureJson('getconfig.json')
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname
    calls.push({
      path,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    if (path.endsWith('/ilink/bot/getconfig')) return jsonResponse(config)
    if (path.endsWith('/ilink/bot/sendtyping')) return jsonResponse({ ret: 0 })
    throw new Error(`unexpected ${url}`)
  }
  const account = {
    ...ACCOUNT,
    getContextToken(peer) {
      return peer === 'acct-1:fixture-user@im.wechat' ? 'fixture-context-token' : undefined
    },
  }
  const api = createIlinkApi({ fetch, baseUrl: BASE_URL, token: ACCOUNT.token })

  await api.sendTyping({ account, toUserId: 'fixture-user@im.wechat', status: 1 })
  await api.sendTyping({ account, toUserId: 'fixture-user@im.wechat', status: 2 })

  assert.deepEqual(
    calls.map((call) => call.path),
    ['/ilink/bot/getconfig', '/ilink/bot/sendtyping', '/ilink/bot/sendtyping'],
  )
  assert.deepEqual(calls[0].body, {
    ilink_user_id: 'fixture-user@im.wechat',
    context_token: 'fixture-context-token',
    base_info: { channel_version: '2.4.10', bot_agent: 'dsh-weixin/0.1.0' },
  })
  assert.deepEqual(calls[1].body, {
    ilink_user_id: 'fixture-user@im.wechat',
    typing_ticket: 'fixture-typing-ticket',
    status: 1,
    base_info: { channel_version: '2.4.10', bot_agent: 'dsh-weixin/0.1.0' },
  })
  assert.equal(calls[2].body.status, 2)
})

test('sendTyping degrades when getconfig returns no ticket and does not hammer', async () => {
  let configCalls = 0
  const fetch = async (url) => {
    if (new URL(url).pathname.endsWith('/ilink/bot/getconfig')) {
      configCalls += 1
      return jsonResponse({ ret: 0 })
    }
    throw new Error(`unexpected ${url}`)
  }
  const api = createIlinkApi({ fetch, baseUrl: BASE_URL, token: ACCOUNT.token })
  const attempt = () =>
    api.sendTyping({ account: ACCOUNT, toUserId: 'fixture-user@im.wechat', status: 1 })
  await assert.rejects(
    attempt(),
    (error) => error instanceof IlinkError && error.code === 'TYPING_UNAVAILABLE',
  )
  await assert.rejects(
    attempt(),
    (error) => error instanceof IlinkError && error.code === 'TYPING_UNAVAILABLE',
  )
  assert.equal(configCalls, 1)
})

test('sendTyping rejects an invalid status', async () => {
  const api = createIlinkApi({ fetch: makeFetchSequence([]), baseUrl: BASE_URL })
  await assert.rejects(
    api.sendTyping({ account: ACCOUNT, toUserId: 'peer', status: 9 }),
    (error) => error instanceof IlinkError && error.code === 'INVALID_REQUEST',
  )
})

test('sendTyping tolerates an empty 200 response body', async () => {
  const config = await readProtocolFixtureJson('getconfig.json')
  const fetch = async (url) => {
    const path = new URL(url).pathname
    if (path.endsWith('/ilink/bot/getconfig')) return jsonResponse(config)
    if (path.endsWith('/ilink/bot/sendtyping')) return textResponse('', { status: 200 })
    throw new Error(`unexpected ${url}`)
  }
  const api = createIlinkApi({ fetch, baseUrl: BASE_URL, token: ACCOUNT.token })
  await api.sendTyping({ account: ACCOUNT, toUserId: 'fixture-user@im.wechat', status: 1 })
})

test('notifyStart and notifyStop post to their endpoints', async () => {
  const fetch = makeFetchSequence([
    textResponse('', { status: 200 }),
    textResponse('', { status: 200 }),
  ])
  const api = createIlinkApi({ fetch, baseUrl: BASE_URL, token: ACCOUNT.token })
  await api.notifyStart({ account: ACCOUNT })
  await api.notifyStop({ account: ACCOUNT })
  assert.equal(fetch.calls[0].url, `${BASE_URL}/ilink/bot/msg/notifystart`)
  assert.equal(fetch.calls[1].url, `${BASE_URL}/ilink/bot/msg/notifystop`)
})
