/**
 * Connector-account registration for the Weixin vendor CLI (issue #68,
 * docs/008-connection-ux.md).
 *
 * Third-party plugins cannot add a Remote namespace, so the Plugins page's
 * account card is the connection UX: `ctx.cliAccounts.register` runs
 * `bin/weixin-cli.mjs`, receives the QR display link through `control.offer`,
 * and publishes the credential-free account state. The settings page stays
 * configuration-only (#75).
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Absolute path of the bundled CLI, resolved next to this module. Windows
 * cannot spawn a `.mjs` directly, so the package ships a `.cmd` shim there.
 */
export function cliExecutable() {
  const name = process.platform === 'win32' ? 'weixin-cli.cmd' : 'weixin-cli.mjs'
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', name)
}

const PACKAGE_NAME = '@kuaizhongqiang/dsh-weixin'
const AUTHORIZATION_HOSTS = ['ilinkai.weixin.qq.com', 'weixin.qq.com']

const dictionaries = {
  en: {
    title: 'Weixin account',
    hint: 'Scan a QR code with the personal Weixin account that should drive this bot.',
    connect: 'Connect',
    check: 'Check',
    disconnect: 'Unlink',
    connected: 'Connected',
    disconnected: 'Not connected',
    unchecked: 'Not checked yet',
    needsRescan: 'Needs a new scan',
    checking: 'Checking…',
    authorizing: 'Waiting for the QR scan…',
    authTitle: 'Connect Weixin',
    authBody: 'Open the link below and scan it with Weixin. The QR code expires after 5 minutes.',
    connectAction: 'Show QR code',
    cancel: 'Cancel',
    checkFailed: 'The Weixin connection could not be checked.',
    connectFailed: 'The Weixin login did not finish. Generate a fresh QR code and try again.',
    logoutFailed: 'Unlinking the account failed.',
    logoutConfirm: 'The bot token will be removed; the Weixin sessions stay in DSH. Scan again to reconnect.',
    connectedNote: 'Connection state is also available to the agent through wechat_status.',
  },
  zh: {
    title: '微信账号',
    hint: '用要驱动此 bot 的个人微信号扫码连接。',
    connect: '连接',
    check: '检查',
    disconnect: '解绑',
    connected: '已连接',
    disconnected: '未连接',
    unchecked: '尚未检查',
    needsRescan: '需重新扫码',
    checking: '检查中…',
    authorizing: '等待扫码…',
    authTitle: '连接微信',
    authBody: '打开下面的链接并用微信扫码；二维码 5 分钟内有效。',
    connectAction: '显示二维码',
    cancel: '取消',
    checkFailed: '微信连接状态检查失败。',
    connectFailed: '微信登录未完成；请重新生成二维码后再试。',
    logoutFailed: '解绑失败。',
    logoutConfirm: '将清除 bot token（DSH 里的历史会话保留）；重新扫码即可再连。',
    connectedNote: '会话里也可以让 agent 用 wechat_status 查看连接状态。',
  },
}

const OPERATIONS = Object.freeze([
  { kind: 'check' },
  { kind: 'connect', notice: 'connected' },
  { kind: 'disconnect', notice: 'disconnected' },
])

function accountOf(store) {
  return store.connectorAccount()
}

function parseJsonOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout : ''
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{') && line.endsWith('}'))
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index])
    } catch {
      // Keep looking for an earlier JSON line.
    }
  }
  return null
}

/** Extract the QR display link from one CLI output line. */
export function extractLoginUrl(line) {
  const text = typeof line === 'string' ? line.trim() : ''
  if (text === '') return null
  if (text.startsWith('QR_URL ')) {
    const candidate = text.slice('QR_URL '.length).trim()
    return /^https:\/\//i.test(candidate) ? candidate : null
  }
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      for (const key of ['url', 'qrcode_img_content', 'qrcodeImgContent']) {
        if (typeof parsed?.[key] === 'string' && /^https:\/\//i.test(parsed[key])) {
          return parsed[key]
        }
      }
    } catch {
      // Fall through to the URL regex.
    }
  }
  const match = /https:\/\/[^\s"'<>]+/i.exec(text)
  return match ? match[0].replace(/[),.;]+$/, '') : null
}

function resultFailure(text) {
  return { text }
}

/**
 * Register the Weixin account card.
 *
 * @param {object} ctx - plugin context with `cliAccounts.register`.
 * @param {object} options
 * @param {import('./accounts.mjs').AccountStore} options.store
 * @param {(level: string, message: string, meta?: object) => void} [options.logger]
 * @returns {object} the cliAccounts handle.
 */
export function registerCliAccount(ctx, options = {}) {
  if (!ctx || !ctx.cliAccounts || typeof ctx.cliAccounts.register !== 'function') {
    throw new TypeError('registerCliAccount requires ctx.cliAccounts.register')
  }
  const store = options.store
  if (!store || typeof store.connectorAccount !== 'function') {
    throw new TypeError('registerCliAccount requires an AccountStore')
  }
  const logger = typeof options.logger === 'function' ? options.logger : () => {}

  const registration = {
    name: 'weixin',
    packageName: PACKAGE_NAME,
    cli: {
      product: '微信',
      program: 'weixin-cli',
      executable: cliExecutable(),
    },
    account: accountOf(store),
    check: 'check',
    cancellable: ['authorizing'],
    authorizationHosts: AUTHORIZATION_HOSTS,
    dictionaries,
    operations(text) {
      return OPERATIONS.map((operation) => ({
        kind: operation.kind,
        ...(operation.notice ? { notice: text(operation.notice) } : {}),
      }))
    },
    copy(text) {
      return {
        title: text('title'),
        hint: text('hint'),
        activation: {
          title: text('authTitle'),
          body: text('authBody'),
          connect: text('connectAction'),
        },
      }
    },
    async perform(kind, control, signal) {
      if (kind === 'check') {
        control.stage('checking')
        const result = await control.run('status', ['auth', 'status', '--json'], signal)
        if (result.exitCode !== 0) throw new Error('weixin-cli auth status failed')
        const parsed = parseJsonOutput(result.stdout)
        if (!parsed) throw new Error('weixin-cli auth status returned no JSON')
        await store.reload()
        control.publish(accountOf(store))
        return
      }
      if (kind === 'connect') {
        control.stage('authorizing')
        const result = await control.run('login', ['auth', 'login', '--json'], signal, {
          awaitsUser: true,
          onLine(_stream, line) {
            const url = extractLoginUrl(line)
            if (url) control.offer(url)
          },
        })
        if (result.exitCode !== 0) {
          logger('warn', 'weixin connector login failed', { exitCode: result.exitCode })
          throw new Error('weixin-cli auth login failed')
        }
        await store.reload()
        control.publish(accountOf(store))
        return
      }
      if (kind === 'disconnect') {
        const result = await control.run('logout', ['auth', 'logout', '--json'], signal)
        if (result.exitCode !== 0) throw new Error('weixin-cli auth logout failed')
        await store.reload()
        control.publish(accountOf(store))
        return
      }
      throw new Error(`unsupported weixin operation: ${kind}`)
    },
    present(view, text) {
      const account = view?.account ?? { state: 'out', needsRescan: false }
      const operation = view?.operation
      const failed = view?.result?.outcome === 'failed'
      const buttons = []
      if (operation && operation.cancellable) {
        buttons.push({ label: text('cancel'), command: { kind: 'cancel' } })
      } else if (account.state === 'in') {
        buttons.push({
          label: text('disconnect'),
          command: { kind: 'start', operation: 'disconnect' },
          variant: 'ghost',
          confirm: { title: text('disconnect'), body: text('logoutConfirm'), label: text('disconnect') },
        })
        buttons.push({ label: text('check'), command: { kind: 'start', operation: 'check' }, variant: 'ghost' })
      } else {
        buttons.push({
          label: text('connect'),
          command: { kind: 'start', operation: 'connect' },
          variant: 'primary',
        })
        buttons.push({ label: text('check'), command: { kind: 'start', operation: 'check' }, variant: 'ghost' })
      }

      let phase = 'disconnected'
      let status = text('disconnected')
      if (operation) {
        phase = operation.phase === 'authorizing' ? 'connecting' : 'checking'
        status = operation.phase === 'authorizing' ? text('authorizing') : text('checking')
      } else if (account.state === 'in') {
        phase = 'connected'
        status = text('connected')
      } else if (account.state === 'unchecked') {
        phase = 'checking'
        status = text('unchecked')
      } else if (account.needsRescan === true) {
        status = text('needsRescan')
      }

      const notes = []
      if (account.state === 'in') notes.push({ text: text('connectedNote') })

      const display = {
        phase,
        status,
        buttons,
        notes,
      }
      if (failed) {
        display.phase = 'unavailable'
        display.failure = resultFailure(text('connectFailed'))
      }
      return display
    },
  }

  return ctx.cliAccounts.register(registration)
}
