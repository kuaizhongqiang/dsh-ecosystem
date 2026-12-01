#!/usr/bin/env node
/**
 * `weixin-cli` — the vendor CLI registered with `ctx.cliAccounts` (issue #68,
 * docs/008-connection-ux.md).
 *
 * Commands:
 *   auth status --json   {authorized, needsRescan, botIdPrefix, accounts}
 *   auth login --json    prints `QR_URL <https://…>` lines while waiting, then
 *                        {authorized:true, botIdPrefix, accountId} on success
 *   auth logout --json   clears the bot token/cursor (sessions stay)
 *   status --json        credential-free account/connection snapshot
 *
 * Pure Node, no dependencies. The QR login itself is the vendored protocol
 * layer (#67); when it is not installed the command exits 3 with a stable
 * `PROTOCOL_UNAVAILABLE` JSON error instead of printing a stack trace.
 */

import { randomUUID } from 'node:crypto'

import {
  maskPeerId,
  AccountStore,
} from '../src/accounts.mjs'
import { createLogger } from '../src/log.mjs'

const args = process.argv.slice(2)
const json = args.includes('--json')
const command = args.filter((arg) => !arg.startsWith('--'))[0] ?? ''
const subcommand = args.filter((arg) => !arg.startsWith('--'))[1] ?? ''
const verifyCode = optionValue('--verify-code')

const logger = createLogger({
  file: null,
  level: 'warn',
  onRecord(record) {
    process.stderr.write(`[weixin-cli] ${record.msg}\n`)
  },
})

function optionValue(name) {
  const index = args.indexOf(name)
  return index >= 0 && typeof args[index + 1] === 'string' ? args[index + 1] : ''
}

function print(value) {
  if (json) {
    process.stdout.write(`${JSON.stringify(value)}\n`)
  } else if (typeof value === 'string') {
    process.stdout.write(`${value}\n`)
  } else {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
  }
}

function fail(code, message, exitCode = 3) {
  print({ ok: false, code, message })
  process.exitCode = exitCode
}

function accountStore() {
  return new AccountStore({ log: logger })
}

function publicStatus(store) {
  const view = store.connectorAccount()
  return {
    authorized: view.state === 'in',
    needsRescan: view.needsRescan === true,
    botIdPrefix: view.botIdPrefix,
    label: view.label,
    accounts: store.publicAccounts(),
  }
}

async function authStatus() {
  const store = accountStore()
  await store.load()
  print(publicStatus(store))
}

async function status() {
  const store = accountStore()
  await store.load()
  print({ ok: true, ...publicStatus(store) })
}

async function authLogout() {
  const store = accountStore()
  await store.load()
  const accounts = store.list()
  if (accounts.length === 0) {
    print({ ok: true, authorized: false, removed: 0 })
    return
  }
  for (const account of accounts) await store.clearToken(account.id)
  await store.flush()
  print({ ok: true, authorized: false, removed: accounts.length })
}

async function authLogin() {
  let protocol
  try {
    protocol = await import('../src/protocol/index.mjs')
  } catch (error) {
    if (
      error?.code === 'ERR_MODULE_NOT_FOUND' &&
      /protocol[\\/]index\.mjs/.test(String(error.message ?? ''))
    ) {
      fail(
        'PROTOCOL_UNAVAILABLE',
        'iLink 协议层（issue #67）尚未安装；安装后重新连接即可。',
        3,
      )
      return
    }
    throw error
  }
  if (typeof protocol.createQrLogin !== 'function') {
    fail('PROTOCOL_UNAVAILABLE', 'iLink 协议层缺少 createQrLogin。', 3)
    return
  }

  const store = accountStore()
  await store.load()
  const login = protocol.createQrLogin({
    logger,
    ...(process.env.WEIXIN_CLI_BASE_URL
      ? { baseUrl: process.env.WEIXIN_CLI_BASE_URL }
      : {}),
  })
  const started = await login.start({ localTokenList: store.tokens() })
  emitQr(started.qrcodeImgContent, started.expiresAt)

  if (verifyCode !== '') {
    try {
      login.submitVerifyCode(verifyCode)
    } catch {
      fail('INVALID_VERIFY_CODE', '校验码格式不正确。', 3)
      return
    }
  }

  const result = await login.wait({
    timeoutMs: 8 * 60 * 1000,
    onQrCode(info) {
      emitQr(info.qrcodeImgContent, info.expiresAt)
    },
    onStatus(statusEvent) {
      if (statusEvent?.status === 'scaned') {
        print({ type: 'status', status: 'scaned', message: '已扫码，请在手机上确认。' })
      }
    },
  })

  if (result.connected !== true) {
    if (result.reason === 'need_verifycode') {
      fail('NEED_VERIFY_CODE', '手机微信要求输入数字校验码；请用 --verify-code 重试。', 3)
      return
    }
    fail('LOGIN_FAILED', `微信登录未完成：${String(result.reason ?? 'unknown')}`, 3)
    return
  }

  const credentials = result.credentials ?? {}
  const existing =
    store.getByBotId(credentials.botId) ??
    store.list().find((account) => account.owner !== '' && account.owner === credentials.userId)
  if (result.alreadyConnected === true && credentials.botToken === undefined && existing) {
    await store.upsert({ id: existing.id, status: 'connected' })
  } else if (credentials.botToken !== undefined) {
    await store.upsert({
      id: credentials.botId,
      botId: credentials.botId,
      botToken: credentials.botToken,
      baseurl: credentials.baseUrl,
      owner: credentials.userId,
      status: 'connected',
      label: existing?.label,
      channelVersion: existing?.channelVersion,
      default: true,
    })
  } else if (existing) {
    await store.upsert({ id: existing.id, status: 'connected' })
  } else {
    fail('LOGIN_FAILED', '登录成功但服务端没有返回 bot token。', 3)
    return
  }
  await store.flush()
  const account = store.defaultAccount()
  print({
    ok: true,
    authorized: true,
    botIdPrefix: maskPeerId(account?.botId || account?.id || '').split('@')[0],
    accountId: account?.id ?? '',
    alreadyConnected: result.alreadyConnected === true,
  })
}

function emitQr(url, expiresAt) {
  if (typeof url !== 'string' || url === '') return
  process.stdout.write(`QR_URL ${url}\n`)
  print({ type: 'qr', url, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null, id: randomUUID() })
}

async function main() {
  if (command === '' || command === 'help' || args.includes('--help') || args.includes('-h')) {
    print(
      [
        'weixin-cli <command> [--json]',
        '  auth status --json',
        '  auth login --json [--verify-code <pin>]',
        '  auth logout --json',
        '  status --json',
      ].join('\n'),
    )
    return
  }
  if (command === 'auth' && subcommand === 'status') return authStatus()
  if (command === 'auth' && subcommand === 'login') return authLogin()
  if (command === 'auth' && subcommand === 'logout') return authLogout()
  if (command === 'status') return status()
  fail('UNKNOWN_COMMAND', `unknown command: ${args.join(' ')}`, 2)
}

main().catch((error) => {
  fail('CLI_ERROR', error instanceof Error ? error.message : String(error), 1)
})
