import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

import { createAccountStore } from '../src/accounts.mjs'
import { extractLoginUrl } from '../src/cli.mjs'

const run = promisify(execFile)
const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'weixin-cli.mjs')

async function tempHome(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function seed(home) {
  const store = createAccountStore({ dshHome: home, log: () => {} })
  await store.load()
  await store.upsert({
    id: 'bot-1',
    botId: 'bot-1@im.bot',
    botToken: 'secret-token',
    baseurl: 'https://ilinkai.weixin.qq.com',
    owner: 'owner@im.wechat',
    status: 'connected',
    default: true,
  })
  await store.flush()
}

async function cli(home, args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [BIN, ...args], {
      env: { ...process.env, DSH_HOME: home },
      timeout: 15_000,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    }
  }
}

test('auth status reports the connected account without leaking the token', async (t) => {
  const home = await tempHome(t)
  await seed(home)
  const result = await cli(home, ['auth', 'status', '--json'])
  assert.equal(result.code, 0)
  const body = JSON.parse(result.stdout.trim())
  assert.equal(body.authorized, true)
  assert.equal(body.botIdPrefix, 'bot-***')
  assert.equal(body.accounts[0].id, 'bot-1')
  assert.equal(result.stdout.includes('secret-token'), false)
})

test('status --json returns the credential-free snapshot', async (t) => {
  const home = await tempHome(t)
  await seed(home)
  const result = await cli(home, ['status', '--json'])
  assert.equal(result.code, 0)
  const body = JSON.parse(result.stdout.trim())
  assert.equal(body.ok, true)
  assert.equal(body.authorized, true)
  assert.equal(body.accounts.length, 1)
})

test('auth logout clears the token but keeps the account entry', async (t) => {
  const home = await tempHome(t)
  await seed(home)
  const result = await cli(home, ['auth', 'logout', '--json'])
  assert.equal(result.code, 0)
  const body = JSON.parse(result.stdout.trim())
  assert.equal(body.authorized, false)
  const payload = JSON.parse(await readFile(join(home, 'weixin', 'accounts.json'), 'utf8'))
  assert.equal(payload.accounts['bot-1'].botToken, '')
  assert.equal(payload.accounts['bot-1'].status, 'needs-login')
})

test('auth login runs the protocol QR flow and writes the account', async (t) => {
  const home = await tempHome(t)
  await seed(home)
  let baseUrl = ''
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url.startsWith('/ilink/bot/get_bot_qrcode')) {
      res.end(
        JSON.stringify({
          qrcode: 'qr-token',
          qrcode_img_content: 'https://weixin.qq.com/qr-login',
        }),
      )
      return
    }
    if (req.url.startsWith('/ilink/bot/get_qrcode_status')) {
      res.end(
        JSON.stringify({
          status: 'confirmed',
          bot_token: 'cli-token',
          ilink_bot_id: 'bot-cli',
          baseurl: baseUrl,
          ilink_user_id: 'cli-owner@im.wechat',
        }),
      )
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  baseUrl = `http://127.0.0.1:${server.address().port}`

  const { execFile: runFile } = await import('node:child_process')
  const result = await new Promise((resolve) => {
    runFile(
      process.execPath,
      [BIN, 'auth', 'login', '--json'],
      { env: { ...process.env, DSH_HOME: home, WEIXIN_CLI_BASE_URL: baseUrl }, timeout: 15_000 },
      (error, stdout, stderr) => {
        resolve({
          code: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
          stdout,
          stderr,
        })
      },
    )
  })
  assert.equal(result.code, 0, result.stderr)
  const body = JSON.parse(result.stdout.trim().split(/\r?\n/).filter((line) => line.startsWith('{')).pop())
  assert.equal(body.authorized, true)
  assert.equal(body.accountId, 'bot-cli')
  assert.equal(result.stdout.includes('cli-token'), false)
  const payload = JSON.parse(await readFile(join(home, 'weixin', 'accounts.json'), 'utf8'))
  assert.equal(payload.accounts['bot-cli'].botToken, 'cli-token')
  assert.equal(payload.accounts['bot-cli'].owner, 'cli-owner@im.wechat')
  assert.equal(payload.accounts['bot-cli'].status, 'connected')
})

test('extractLoginUrl accepts the CLI line and JSON forms', () => {
  assert.equal(
    extractLoginUrl('QR_URL https://weixin.qq.com/x?q=1'),
    'https://weixin.qq.com/x?q=1',
  )
  assert.equal(
    extractLoginUrl('{"type":"qr","url":"https://liteapp.weixin.qq.com/a"}'),
    'https://liteapp.weixin.qq.com/a',
  )
  assert.equal(extractLoginUrl('not a link'), null)
  assert.equal(extractLoginUrl('http://weixin.qq.com/x'), null)
})
