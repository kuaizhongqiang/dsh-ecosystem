import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_QR_TTL_MS,
  IlinkError,
  MAX_QR_REFRESH,
  createQrLogin,
} from '../src/protocol/index.mjs'
import {
  makeLogger,
  makeNoWaitSleep,
  makeQrFetch,
  readProtocolFixtureJson,
} from './protocol-helpers.mjs'

const LOGIN_BASE = 'https://ilink.example.invalid'

async function fixtures() {
  return {
    qr: await readProtocolFixtureJson('qrcode.json'),
    statuses: await readProtocolFixtureJson('qr-status.json'),
  }
}

function makeLogin({ qrCodes, statuses, logger, options = {} }) {
  const fetch = makeQrFetch({ qrCodes, statuses })
  const login = createQrLogin({
    fetch,
    baseUrl: LOGIN_BASE,
    logger,
    sleep: makeNoWaitSleep(),
    pollIntervalMs: 1,
    ...options,
  })
  return { fetch, login }
}

test('wait handles wait → confirmed and does not log QR content', async () => {
  const { qr, statuses } = await fixtures()
  const logger = makeLogger()
  const seen = []
  const { fetch, login } = makeLogin({
    qrCodes: [qr],
    statuses: [statuses.wait, statuses.confirmed],
    logger,
  })

  const outcome = await login.wait({ onStatus: (event) => seen.push(event.status) })

  assert.equal(outcome.connected, true)
  assert.equal(outcome.alreadyConnected, false)
  assert.equal(outcome.credentials.botToken, 'fixture-bot-token')
  assert.equal(outcome.credentials.botId, 'fixture-bot@im.bot')
  assert.equal(outcome.credentials.baseUrl, 'https://ilinkai.example.invalid')
  assert.equal(outcome.credentials.userId, 'fixture-owner@im.wechat')
  assert.deepEqual(seen, ['wait', 'confirmed'])
  assert.equal(fetch.qrCalls().length, 1)
  assert.equal(fetch.qrCalls()[0].method, 'POST')
  assert.deepEqual(fetch.qrCalls()[0].body, { local_token_list: [] })
  assert.match(fetch.statusCalls()[0].url, /qrcode=fixture-qr-poll-token/)
  assert.equal(login.qrcodeImgContent, qr.qrcode_img_content)

  const logged = JSON.stringify(logger.lines)
  assert.equal(logged.includes(qr.qrcode_img_content), false)
  assert.equal(logged.includes('fixture-qr-poll-token'), false)
})

test('start returns the display content and honours local tokens', async () => {
  const { qr, statuses } = await fixtures()
  const { fetch, login } = makeLogin({
    qrCodes: [qr],
    statuses: [statuses.confirmed],
  })
  const started = await login.start({ localTokenList: ['fixture-local-token'] })
  assert.equal(started.qrcodeImgContent, qr.qrcode_img_content)
  assert.ok(started.expiresAt > Date.now())
  assert.ok(DEFAULT_QR_TTL_MS > 0)
  assert.deepEqual(fetch.qrCalls()[0].body, {
    local_token_list: ['fixture-local-token'],
  })
})

test('need_verifycode with a callback resubmits the PIN and clears it after scaned', async () => {
  const { qr, statuses } = await fixtures()
  const attempts = []
  const { fetch, login } = makeLogin({
    qrCodes: [qr],
    statuses: [statuses.need_verifycode, statuses.scaned, statuses.confirmed],
  })

  const outcome = await login.wait({
    requestVerifyCode: async (info) => {
      attempts.push(info)
      return '001234'
    },
  })

  assert.equal(outcome.connected, true)
  assert.deepEqual(attempts, [{ attempt: 1, rejected: false }])
  assert.match(fetch.statusCalls()[1].url, /verify_code=001234/)
  // `scaned` means the PIN was accepted; the following poll must drop it.
  assert.equal(fetch.statusCalls()[2].url.includes('verify_code='), false)
})

test('need_verifycode without a callback can be resumed with submitVerifyCode', async () => {
  const { qr, statuses } = await fixtures()
  const { fetch, login } = makeLogin({
    qrCodes: [qr],
    statuses: [statuses.need_verifycode, statuses.confirmed],
  })

  const first = await login.wait()
  assert.deepEqual(first, {
    connected: false,
    reason: 'need_verifycode',
    status: 'need_verifycode',
  })
  login.submitVerifyCode('4321')
  const second = await login.wait()
  assert.equal(second.connected, true)
  assert.match(fetch.statusCalls()[1].url, /verify_code=4321/)
})

test('a rejected PIN is reported to the callback', async () => {
  const { qr, statuses } = await fixtures()
  const attempts = []
  const { login } = makeLogin({
    qrCodes: [qr],
    statuses: [statuses.need_verifycode, statuses.need_verifycode, statuses.confirmed],
  })
  const outcome = await login.wait({
    requestVerifyCode: async (info) => {
      attempts.push(info)
      return info.attempt === 1 ? '1111' : '2222'
    },
  })
  assert.equal(outcome.connected, true)
  assert.deepEqual(attempts, [
    { attempt: 1, rejected: false },
    { attempt: 2, rejected: true },
  ])
})

test('verify_code_blocked refreshes the QR and reports the new content', async () => {
  const { qr, statuses } = await fixtures()
  const secondQr = {
    ...qr,
    qrcode: 'fixture-qr-poll-token-2',
    qrcode_img_content: 'https://example.invalid/weixin/qr/fixture-content-2',
  }
  const refreshed = []
  const { fetch, login } = makeLogin({
    qrCodes: [qr, secondQr],
    statuses: [statuses.verify_code_blocked, statuses.confirmed],
  })

  const outcome = await login.wait({ onQrCode: (event) => refreshed.push(event) })

  assert.equal(outcome.connected, true)
  assert.equal(fetch.qrCalls().length, 2)
  assert.equal(login.refreshCount, 1)
  assert.equal(refreshed.length, 1)
  assert.equal(refreshed[0].qrcodeImgContent, secondQr.qrcode_img_content)
  assert.equal(refreshed[0].refreshCount, 1)
})

test('scaned_but_redirect switches the polling base URL', async () => {
  const { qr, statuses } = await fixtures()
  const { fetch, login } = makeLogin({
    qrCodes: [qr],
    statuses: [statuses.scaned_but_redirect, statuses.confirmed],
  })
  const outcome = await login.wait()
  assert.equal(outcome.connected, true)
  assert.equal(fetch.statusCalls().length, 2)
  assert.match(fetch.statusCalls()[0].url, /^https:\/\/ilink\.example\.invalid\//)
  assert.match(
    fetch.statusCalls()[1].url,
    /^https:\/\/ilinkai-redirect\.example\.invalid\//,
  )
})

test('expired refreshes at most maxRefreshes times, then stops', async () => {
  const { qr, statuses } = await fixtures()
  const { fetch, login } = makeLogin({
    qrCodes: [qr],
    statuses: [statuses.expired],
    options: { maxRefreshes: 2 },
  })
  const outcome = await login.wait()
  assert.equal(outcome.connected, false)
  assert.equal(outcome.reason, 'expired')
  assert.equal(outcome.error.code, 'QR_REFRESH_LIMIT')
  assert.equal(login.refreshCount, 2)
  assert.equal(fetch.qrCalls().length, 3)
  assert.equal(MAX_QR_REFRESH, 3)
})

test('binded_redirect is a success that keeps existing credentials', async () => {
  const { qr, statuses } = await fixtures()
  const { login } = makeLogin({
    qrCodes: [qr],
    statuses: [statuses.binded_redirect],
  })
  const outcome = await login.wait()
  assert.equal(outcome.connected, true)
  assert.equal(outcome.alreadyConnected, true)
  assert.equal(outcome.keepExistingToken, true)
  assert.equal(outcome.credentials.botId, 'fixture-bot-bound@im.bot')

  const { login: noCredsLogin } = makeLogin({
    qrCodes: [qr],
    statuses: [{ status: 'binded_redirect' }],
  })
  const noCreds = await noCredsLogin.wait()
  assert.equal(noCreds.connected, true)
  assert.equal(noCreds.credentials, null)
})

test('confirmed without ilink_bot_id and unknown statuses are failures', async () => {
  const { qr } = await fixtures()
  const { login } = makeLogin({
    qrCodes: [qr],
    statuses: [{ status: 'confirmed', bot_token: 'fixture-token' }],
  })
  const missing = await login.wait()
  assert.equal(missing.connected, false)
  assert.equal(missing.reason, 'confirmed_missing_bot_id')

  const { login: unknownLogin } = makeLogin({
    qrCodes: [qr],
    statuses: [{ status: 'mystery' }],
  })
  const unknown = await unknownLogin.wait()
  assert.equal(unknown.connected, false)
  assert.equal(unknown.reason, 'unknown_status')
})

test('wait returns timeout when the local QR validity window elapses', async () => {
  const { qr, statuses } = await fixtures()
  let now = 0
  const { login } = makeLogin({
    qrCodes: [qr],
    statuses: [statuses.wait],
    options: { now: () => (now += 60_000), timeoutMs: 100_000 },
  })
  const outcome = await login.wait()
  assert.deepEqual(outcome, { connected: false, reason: 'timeout' })
})

test('refresh enforces the configured limit and submitVerifyCode validates input', async () => {
  const { qr } = await fixtures()
  const { login } = makeLogin({
    qrCodes: [qr],
    statuses: [],
    options: { maxRefreshes: 0 },
  })
  await login.start()
  await assert.rejects(
    login.refresh(),
    (error) => error instanceof IlinkError && error.code === 'QR_REFRESH_LIMIT',
  )
  assert.throws(
    () => login.submitVerifyCode('abcd'),
    (error) => error instanceof IlinkError && error.code === 'INVALID_REQUEST',
  )
})
