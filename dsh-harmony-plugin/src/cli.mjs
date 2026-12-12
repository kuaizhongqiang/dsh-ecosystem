/**
 * Connector-account registration for the Harmony pairing CLI.
 *
 * Third-party plugins cannot add a Remote namespace, so the Plugins page
 * account card is the connection UX (mirrors `dsh-weixin/docs/008`):
 * `ctx.cliAccounts.register` runs `bin/harmony-cli.mjs`, receives the QR URL
 * through `control.offer(url)`, and publishes credential-free state.
 *
 * There is no `disconnect` operation: pairing is a persistent single slot and
 * a new scan is the only way to replace the bound device (§4.4: no revoke).
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Absolute path of the bundled CLI (a `.cmd` shim on Windows). */
export function cliExecutable() {
  const file = process.platform === 'win32' ? 'harmony-cli.cmd' : 'harmony-cli.mjs'
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', file)
}

const PACKAGE_NAME = '@kuaizhongqiang/dsh-harmony'

/**
 * Hosts whose pairing links the runtime may offer to the page.
 *
 * `ctx.cliAccounts` validates every offered URL against the registration's
 * `authorizationHosts`; leaving it out made the runtime read `.some` of
 * `undefined` and abort the pairing the moment the CLI printed `QR_URL`
 * (issue #119). Explicit hosts win; otherwise the public URL's host is used.
 * @param {unknown} hosts
 * @param {string} [baseUrl]
 * @returns {string[]}
 */
export function resolveAuthorizationHosts(hosts, baseUrl) {
  const explicit = Array.isArray(hosts) ? hosts : []
  const normalized = explicit
    .filter((host) => typeof host === 'string')
    .map((host) => host.trim().toLowerCase())
    .map((host) => {
      try {
        return new URL(/^[a-z]+:\/\//i.test(host) ? host : `https://${host}`).hostname
      } catch {
        return ''
      }
    })
    .filter((host) => host !== '')
  if (normalized.length > 0) return [...new Set(normalized)]
  try {
    const host = new URL(String(baseUrl ?? '')).hostname
    return host === '' ? [] : [host]
  } catch {
    return []
  }
}

const dictionaries = {
  en: {
    title: 'HarmonyOS device',
    hint: 'Scan the QR code with the HarmonyOS app to bind this dsh instance.',
    connect: 'Scan to bind',
    check: 'Check',
    connected: 'Bound',
    disconnected: 'Not bound',
    unchecked: 'Not checked yet',
    checking: 'Checking…',
    authorizing: 'Waiting for the scan…',
    authTitle: 'Bind a HarmonyOS device',
    authBody:
      'Open this link on the phone (or scan the QR code). The pairing stays valid until the next scan replaces it.',
    connectAction: 'Show QR code',
    cancel: 'Cancel',
    checkFailed: 'The Harmony binding could not be checked.',
    connectFailed: 'Pairing did not finish. Generate a new QR code and scan again.',
    connectedNote: 'The agent can also read this state with harmony_status.',
    rebindNote: 'Scanning again replaces this device; the old device fails on its next request.',
    pairCodeLabel: 'Pairing code:',
    pairLinkLabel: 'Pairing link:',
    pairLinkHint: 'Type the code into the app, or paste the whole link — either one binds this device.',
  },
  zh: {
    title: '鸿蒙设备',
    hint: '用鸿蒙 App 扫描二维码，把这台 dsh 绑定到手机。',
    connect: '扫码绑定',
    check: '检查',
    connected: '已绑定',
    disconnected: '未绑定',
    unchecked: '尚未检查',
    checking: '检查中…',
    authorizing: '等待扫码…',
    authTitle: '绑定鸿蒙设备',
    authBody: '在手机上打开链接（或扫描二维码）。配对一直有效，直到下一次扫码覆盖。',
    connectAction: '显示二维码',
    cancel: '取消',
    checkFailed: '鸿蒙绑定状态检查失败。',
    connectFailed: '配对未完成；请重新生成二维码后再扫。',
    connectedNote: '会话里也可以让 agent 用 harmony_status 查看连接状态。',
    rebindNote: '再次扫码会覆盖当前设备；旧设备下一次请求即失效。',
    pairCodeLabel: '配对码：',
    pairLinkLabel: '配对链接：',
    pairLinkHint: '把配对码输入 App，或整条链接粘贴进去，两种方式都能完成绑定。',
  },
}

const OPERATIONS = Object.freeze([
  { kind: 'check' },
  { kind: 'connect', notice: 'connected' },
])

function accountView(view) {
  if (view === null || view === undefined) {
    return { state: 'unchecked', label: '', slotIdPrefix: '', pairCode: '', needsRescan: false }
  }
  if (view.bound === true) {
    return {
      state: 'in',
      label: view.name ?? '',
      slotIdPrefix: view.slotIdPrefix ?? '',
      deviceKeyPrefix: view.deviceKeyPrefix ?? '',
      sessionId: view.sessionId ?? '',
      pairCode: '',
      needsRescan: false,
    }
  }
  return {
    state: 'out',
    label: '',
    slotIdPrefix: view.slotIdPrefix ?? '',
    // Shown while the slot waits for its first device: the App can be bound with this code
    // instead of a scanned QR fragment (design §4.2.1).
    pairCode: typeof view.pairCode === 'string' ? view.pairCode : '',
    needsRescan: false,
  }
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

/**
 * Extract the QR URL from one CLI output line (`QR_URL <https://…>`).
 * @param {string} line
 * @returns {string|null}
 */
export function extractPairCode(line) {
  const text = typeof line === 'string' ? line.trim() : ''
  if (!text.startsWith('PAIR_CODE ')) return null
  const candidate = text.slice('PAIR_CODE '.length).trim().toUpperCase()
  return /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(candidate) ? candidate : null
}

export function extractQrUrl(line) {
  const text = typeof line === 'string' ? line.trim() : ''
  if (text === '') return null
  if (text.startsWith('QR_URL ')) {
    const candidate = text.slice('QR_URL '.length).trim()
    return /^https?:\/\//i.test(candidate) ? candidate : null
  }
  return null
}

/**
 * Register the Harmony account card.
 *
 * @param {object} ctx - plugin context with `cliAccounts.register`.
 * @param {object} options
 * @param {() => Promise<object>} options.status - redacted binding view.
 * @param {string} [options.baseUrl] - advertised public base URL.
 * @param {number} [options.waitMs] - how long the card waits for a scan.
 * @param {(level: string, message: string, meta?: object) => void} [options.log]
 * @param {object} [options.initialAccount] - precomputed account view.
 * @returns {object} the cliAccounts handle.
 */
export function registerCliAccount(ctx, options = {}) {
  if (!ctx || !ctx.cliAccounts || typeof ctx.cliAccounts.register !== 'function') {
    throw new TypeError('registerCliAccount requires ctx.cliAccounts.register')
  }
  if (typeof options.status !== 'function') {
    throw new TypeError('registerCliAccount requires options.status()')
  }
  const log = typeof options.log === 'function' ? options.log : () => {}
  const waitMs = Number.isSafeInteger(options.waitMs) ? options.waitMs : 10 * 60 * 1000

  const registration = {
    name: 'harmony',
    packageName: PACKAGE_NAME,
    cli: {
      product: '鸿蒙',
      program: 'harmony-cli',
      executable: cliExecutable(),
    },
    account: accountView(options.initialAccount),
    check: 'check',
    cancellable: ['authorizing'],
    authorizationHosts: resolveAuthorizationHosts(options.authorizationHosts, options.baseUrl),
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
        const result = await control.run('status', ['status', '--json'], signal)
        if (result.exitCode !== 0) throw new Error('harmony-cli status failed')
        const parsed = parseJsonOutput(result.stdout)
        if (!parsed) throw new Error('harmony-cli status returned no JSON')
        control.publish(accountView(parsed))
        return
      }
      if (kind === 'connect') {
        control.stage('authorizing')
        const args = ['pair', '--json', '--wait-ms', String(waitMs)]
        if (typeof options.baseUrl === 'string' && options.baseUrl !== '') {
          args.push('--base-url', options.baseUrl)
        }
        const result = await control.run('pair', args, signal, {
          awaitsUser: true,
          onLine(_stream, line) {
            const url = extractQrUrl(line)
            if (url) control.offer(url)
            const code = extractPairCode(line)
            if (code) control.publish({ ...accountView({}), pairCode: code })
          },
        })
        if (result.exitCode !== 0) {
          log('warn', 'harmony connector pairing failed', { exitCode: result.exitCode })
          throw new Error('harmony-cli pair failed')
        }
        const view = await options.status()
        control.publish(accountView(view))
        return
      }
      throw new Error(`unsupported harmony operation: ${kind}`)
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
          label: text('connect'),
          command: { kind: 'start', operation: 'connect' },
          variant: 'ghost',
        })
        buttons.push({
          label: text('check'),
          command: { kind: 'start', operation: 'check' },
          variant: 'ghost',
        })
      } else {
        buttons.push({
          label: text('connect'),
          command: { kind: 'start', operation: 'connect' },
          variant: 'primary',
        })
        buttons.push({
          label: text('check'),
          command: { kind: 'start', operation: 'check' },
          variant: 'ghost',
        })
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
      }

      const notes = []
      if (account.state === 'in') {
        notes.push({ text: text('connectedNote') })
        notes.push({ text: text('rebindNote') })
      }
      // The no-camera path: show the readable code (and the full pairing string) while the
      // operation waits, so the phone can be bound without scanning anything (design §4.2.1).
      if (phase === 'connecting') {
        if (typeof account.pairCode === 'string' && account.pairCode !== '') {
          notes.push({ text: `${text('pairCodeLabel')} ${account.pairCode}` })
        }
        const authorizationUrl = view?.operation?.authorizationUrl
        if (typeof authorizationUrl === 'string' && authorizationUrl !== '') {
          notes.push({ text: `${text('pairLinkLabel')} ${authorizationUrl}` })
          notes.push({ text: text('pairLinkHint') })
        }
      }

      const display = { phase, status, buttons, notes }
      if (failed) {
        display.phase = 'unavailable'
        display.failure = { text: text('connectFailed') }
      }
      return display
    },
  }

  return ctx.cliAccounts.register(registration)
}
