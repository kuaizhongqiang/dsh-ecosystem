/**
 * Multi-account persistence for dsh-weixin (issue #68, docs/003-security.md §5).
 *
 * One JSON file at `$DSH_HOME/weixin/accounts.json` (0600, parent 0700) holds
 * every account's bot token, base URL, `get_updates_buf` cursor, per-peer
 * `context_token` and per-peer `lastInboundAt`. Nothing else is persisted here:
 * session mappings belong to the bridge (`state.json`) and message bodies never
 * touch this file.
 *
 * The file is shared by the Host plugin and `bin/weixin-cli.mjs`, so every
 * mutation reloads the on-disk state first and writes atomically (tmp+rename).
 * That keeps a CLI login from dropping cursors the Host just saved, and vice
 * versa. Writes are serialized inside one process.
 */

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { resolveDshHome } from './bridge/state.mjs'
import { redactText } from './log.mjs'

export const ACCOUNTS_VERSION = 1
export const DEFAULT_CHANNEL_VERSION = '2.4.10'

export const ACCOUNT_STATUS = Object.freeze({
  CONNECTED: 'connected',
  RECONNECTING: 'reconnecting',
  NEEDS_LOGIN: 'needs-login',
  ERROR: 'error',
  DISABLED: 'disabled',
  UNKNOWN: 'unknown',
})

const STATUS_SET = new Set(Object.values(ACCOUNT_STATUS))

/** Default account file under `$DSH_HOME/weixin/accounts.json`. */
export function defaultAccountsFile(dshHome) {
  return join(resolveDshHome(dshHome), 'weixin', 'accounts.json')
}

/** Mask the local part of a peer/bot id, keeping a short prefix and the domain. */
export function maskPeerId(value) {
  const text = typeof value === 'string' ? value : ''
  if (text === '') return ''
  const at = text.indexOf('@')
  if (at <= 0) return text.length <= 8 ? text : `${text.slice(0, 4)}***`
  const local = text.slice(0, at)
  const domain = text.slice(at)
  return `${local.slice(0, Math.min(4, local.length))}***${domain}`
}

/** Mask a token for redacted views/logs. Never return more than 4 characters. */
export function maskToken(value) {
  const text = typeof value === 'string' ? value : ''
  if (text === '') return null
  return `${text.slice(0, Math.min(4, text.length))}***`
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function finite(value, fallback = 0) {
  return Number.isFinite(value) ? Math.floor(value) : fallback
}

function splitPeer(peer) {
  if (typeof peer !== 'string' || peer === '') return { accountId: null, peer: '' }
  const index = peer.indexOf(':')
  if (index <= 0) return { accountId: null, peer }
  return { accountId: peer.slice(0, index), peer: peer.slice(index + 1) }
}

function sanitizeTokens(value) {
  const result = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const [key, token] of Object.entries(value)) {
    if (typeof key !== 'string' || key === '') continue
    if (typeof token === 'string' && token !== '') result[key] = token
  }
  return result
}

function sanitizeInbound(value) {
  const result = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const [key, at] of Object.entries(value)) {
    if (typeof key !== 'string' || key === '') continue
    if (Number.isFinite(at)) result[key] = Math.floor(at)
  }
  return result
}

function sanitizeError(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const code = firstString(value.code, value.errcode, value.ret, 'ERROR')
  const message = firstString(value.message, value.errmsg, value.reason, 'unknown error')
  return {
    code: code.slice(0, 80),
    message: redactText(message).slice(0, 300),
    ...(Number.isFinite(value.at) ? { at: Math.floor(value.at) } : {}),
  }
}

/** Whitelist one account object; returns null when no stable id can be found. */
export function sanitizeAccount(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const botId = firstString(raw.botId, raw.bot_id, raw.ilink_bot_id, raw.ilinkBotId)
  const id = firstString(raw.id, raw.accountId, raw.account_id, botId)
  if (id === '') return null
  const botToken = firstString(raw.botToken, raw.bot_token, raw.token)
  const statusRaw = firstString(raw.status)
  const status = STATUS_SET.has(statusRaw)
    ? statusRaw
    : botToken !== ''
      ? ACCOUNT_STATUS.CONNECTED
      : ACCOUNT_STATUS.NEEDS_LOGIN
  const owner = firstString(raw.owner, raw.ilinkUserId, raw.ilink_user_id, raw.userId)
  return {
    id,
    label: firstString(raw.label, raw.name) || `微信 ${maskPeerId(botId || id)}`,
    botId,
    botToken,
    baseurl: firstString(raw.baseurl, raw.baseUrl, raw.base_url),
    owner,
    status,
    cursor: firstString(raw.cursor, raw.get_updates_buf),
    contextTokens: sanitizeTokens(raw.contextTokens ?? raw.context_tokens),
    lastInboundAt: sanitizeInbound(raw.lastInboundAt ?? raw.last_inbound_at),
    lastError: sanitizeError(raw.lastError ?? raw.last_error),
    createdAt: finite(raw.createdAt ?? raw.created_at),
    updatedAt: finite(raw.updatedAt ?? raw.updated_at),
    channelVersion: firstString(raw.channelVersion, raw.channel_version) || DEFAULT_CHANNEL_VERSION,
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Account store shared by the Host plugin and the connector CLI.
 */
export class AccountStore {
  #file
  #log
  #now
  #accounts = new Map()
  #defaultAccountId = ''
  #loadPromise = null
  #loaded = false
  #chain = Promise.resolve()
  #writeSeq = 0

  /**
   * @param {object} [options]
   * @param {string} [options.dshHome]
   * @param {string|null} [options.file] - null = memory only (tests).
   * @param {(level: string, message: string, meta?: object) => void} [options.log]
   * @param {() => number} [options.now]
   */
  constructor(options = {}) {
    this.#file =
      options.file === null
        ? null
        : typeof options.file === 'string' && options.file !== ''
          ? options.file
          : defaultAccountsFile(options.dshHome)
    this.#log = typeof options.log === 'function' ? options.log : () => {}
    this.#now = typeof options.now === 'function' ? options.now : Date.now
  }

  get file() {
    return this.#file
  }

  get defaultAccountId() {
    return this.#defaultAccountId
  }

  async load() {
    if (this.#loaded) return this
    if (this.#loadPromise) return this.#loadPromise
    this.#loadPromise = (async () => {
      await this.#readDisk({ initial: true })
      this.#loaded = true
      return this
    })()
    try {
      return await this.#loadPromise
    } finally {
      this.#loadPromise = null
    }
  }

  /** Re-read the file (the connector CLI writes it in another process). */
  async reload() {
    if (this.#file === null) {
      this.#loaded = true
      return this
    }
    await this.#readDisk({ initial: true })
    this.#loaded = true
    return this
  }

  /** Raw in-memory copies in insertion order (never expose these objects). */
  list() {
    return [...this.#accounts.values()].map(clone)
  }

  get(id) {
    const account = this.#accounts.get(id)
    return account ? clone(account) : null
  }

  getByBotId(botId) {
    for (const account of this.#accounts.values()) {
      if (account.botId === botId || account.id === botId) return clone(account)
    }
    return null
  }

  defaultAccount() {
    const configured = this.#accounts.get(this.#defaultAccountId)
    if (configured) return clone(configured)
    const first = this.#accounts.values().next()
    return first.done ? null : clone(first.value)
  }

  /** Bot tokens for QR `local_token_list` (most recent first, ≤10). */
  tokens() {
    return [...this.#accounts.values()]
      .filter((account) => account.botToken !== '')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 10)
      .map((account) => account.botToken)
  }

  /**
   * Insert or merge one account. A supplied token makes the account connected
   * unless the caller explicitly asks for another status.
   */
  upsert(input) {
    if (!input || typeof input !== 'object') {
      return Promise.reject(new TypeError('upsert() requires an account object'))
    }
    return this.#mutate(() => {
      const probe = sanitizeAccount(input)
      if (!probe) throw new TypeError('upsert() requires an id, botId or accountId')
      const previous = this.#accounts.get(probe.id)
      const next = sanitizeAccount({
        ...(previous ?? {}),
        ...input,
        createdAt: previous?.createdAt || input.createdAt || this.#now(),
        updatedAt: this.#now(),
      })
      if (!next) throw new TypeError('upsert() requires an id, botId or accountId')
      if (input.status === undefined) {
        next.status =
          next.botToken !== ''
            ? ACCOUNT_STATUS.CONNECTED
            : previous?.status === ACCOUNT_STATUS.NEEDS_LOGIN
              ? ACCOUNT_STATUS.NEEDS_LOGIN
              : next.status
      }
      if (next.botToken !== '' && next.status !== ACCOUNT_STATUS.DISABLED) {
        if (input.status === undefined) next.status = ACCOUNT_STATUS.CONNECTED
        if (input.lastError === undefined) next.lastError = null
      }
      next.updatedAt = this.#now()
      this.#accounts.set(next.id, next)
      if (this.#defaultAccountId === '' || input.default === true) {
        this.#defaultAccountId = next.id
      }
      return clone(next)
    })
  }

  remove(id) {
    return this.#mutate(() => {
      const removed = this.#accounts.delete(id)
      if (this.#defaultAccountId === id) {
        const first = this.#accounts.keys().next()
        this.#defaultAccountId = first.done ? '' : first.value
      }
      return removed
    })
  }

  /** Unlink an account while keeping its session history: token, cursor, tokens. */
  clearToken(id) {
    return this.#mutate(() => {
      const account = this.#accounts.get(id)
      if (!account) return null
      account.botToken = ''
      account.cursor = ''
      account.contextTokens = {}
      account.status = ACCOUNT_STATUS.NEEDS_LOGIN
      account.lastError = {
        code: 'LOGGED_OUT',
        message: 'account was unlinked; scan again to reconnect',
        at: this.#now(),
      }
      account.updatedAt = this.#now()
      return clone(account)
    })
  }

  setStatus(id, status, error) {
    if (!STATUS_SET.has(status)) {
      return Promise.reject(new TypeError(`unknown account status: ${status}`))
    }
    return this.#mutate(() => {
      const account = this.#accounts.get(id)
      if (!account) return null
      account.status = status
      account.lastError = error === undefined ? account.lastError : sanitizeError(error)
      account.updatedAt = this.#now()
      return clone(account)
    })
  }

  setCursor(id, cursor) {
    const value = typeof cursor === 'string' ? cursor : ''
    return this.#mutate(() => {
      const account = this.#accounts.get(id)
      if (!account) return false
      account.cursor = value
      account.updatedAt = this.#now()
      return true
    })
  }

  /**
   * Persist one peer's context token. The in-memory map updates immediately so
   * the outbound sender (which reads synchronously) sees the newest value.
   *
   * @param {string} accountId
   * @param {string} peer - `peerUserId` or `accountId:peerUserId`.
   * @param {string} token
   */
  setContextToken(accountId, peer, token) {
    const parsed = splitPeer(peer)
    const peerUserId = parsed.accountId === accountId ? parsed.peer : (parsed.accountId === null ? peer : '')
    if (typeof peerUserId !== 'string' || peerUserId === '') {
      return Promise.reject(new TypeError('setContextToken requires a peer id'))
    }
    if (typeof token !== 'string' || token === '') {
      return Promise.reject(new TypeError('setContextToken requires a non-empty token'))
    }
    const account = this.#accounts.get(accountId)
    if (account) account.contextTokens[peerUserId] = token
    return this.#mutate(() => {
      const current = this.#accounts.get(accountId)
      if (!current) return false
      current.contextTokens[peerUserId] = token
      current.updatedAt = this.#now()
      return true
    })
  }

  /** Synchronous read used by the outbound sender. */
  getContextToken(accountId, peer) {
    const parsed = splitPeer(peer)
    const peerUserId = parsed.accountId === accountId ? parsed.peer : (parsed.accountId === null ? peer : '')
    const account = this.#accounts.get(accountId)
    return account?.contextTokens?.[peerUserId] ?? null
  }

  markInbound(accountId, peer, at = this.#now()) {
    const parsed = splitPeer(peer)
    const peerUserId = parsed.accountId === accountId ? parsed.peer : (parsed.accountId === null ? peer : '')
    if (peerUserId === '') return Promise.reject(new TypeError('markInbound requires a peer id'))
    const when = finite(at, this.#now())
    const account = this.#accounts.get(accountId)
    if (account) account.lastInboundAt[peerUserId] = when
    return this.#mutate(() => {
      const current = this.#accounts.get(accountId)
      if (!current) return false
      current.lastInboundAt[peerUserId] = when
      current.updatedAt = this.#now()
      return true
    })
  }

  /** Synchronous read for the notify service. */
  lastInboundAt(peer) {
    const parsed = splitPeer(peer)
    if (parsed.accountId === null) return null
    const account = this.#accounts.get(parsed.accountId)
    const value = account?.lastInboundAt?.[parsed.peer]
    return Number.isFinite(value) ? value : null
  }

  /** Owner check for a canonical peer key or a bare account id. */
  isOwner(accountIdOrPeer, fromUserId) {
    const parsed = splitPeer(accountIdOrPeer)
    const accountId = parsed.accountId ?? accountIdOrPeer
    const account = this.#accounts.get(accountId)
    if (!account || typeof fromUserId !== 'string' || fromUserId === '') return false
    return account.owner !== '' && account.owner === fromUserId
  }

  /** Credential-free view for `wechat_status` and the connector page. */
  publicAccounts() {
    return [...this.#accounts.values()].map((account) => {
      let lastInboundAt = null
      for (const at of Object.values(account.lastInboundAt)) {
        if (Number.isFinite(at) && (lastInboundAt === null || at > lastInboundAt)) lastInboundAt = at
      }
      return {
        id: account.id,
        label: account.label,
        botId: maskPeerId(account.botId || account.id),
        owner: account.owner === '' ? null : maskPeerId(account.owner),
        status: account.status,
        lastInboundAt,
        default: account.id === this.#defaultAccountId,
        tokenMasked: maskToken(account.botToken),
        contextTokenCount: Object.keys(account.contextTokens).length,
        cursorLength: account.cursor.length,
      }
    })
  }

  /** Connector-account view (no tokens, no cursors). */
  connectorAccount() {
    const account = this.defaultAccount()
    if (!account) {
      return { state: 'out', botIdPrefix: '', label: '', needsRescan: false }
    }
    const authorized = account.botToken !== '' && account.status !== ACCOUNT_STATUS.NEEDS_LOGIN
    return {
      state: authorized ? 'in' : 'out',
      botIdPrefix: maskPeerId(account.botId || account.id).split('@')[0],
      label: account.label,
      needsRescan: !authorized && account.botToken !== '',
    }
  }

  async flush() {
    await this.#chain
    return this
  }

  // -- persistence ---------------------------------------------------------

  #mutate(operation) {
    const run = async () => {
      if (!this.#loaded) await this.load()
      await this.#reloadFromDisk()
      const result = await operation()
      await this.#persist()
      return result
    }
    const next = this.#chain.then(run, run)
    this.#chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async #reloadFromDisk() {
    if (this.#file === null) return
    let raw
    try {
      raw = await readFile(this.#file, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') return
      this.#log('warn', 'weixin accounts file unreadable; keeping in-memory state', {
        code: err?.code ?? 'error',
      })
      return
    }
    try {
      this.#applyPayload(JSON.parse(raw))
    } catch {
      this.#log('warn', 'weixin accounts file is corrupt; keeping in-memory state')
      await this.#quarantine()
    }
  }

  async #readDisk({ initial = false } = {}) {
    if (this.#file === null) return
    let raw
    try {
      raw = await readFile(this.#file, 'utf8')
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this.#log('warn', 'weixin accounts file unreadable; starting empty', {
          code: err?.code ?? 'error',
        })
      }
      if (initial) {
        this.#accounts.clear()
        this.#defaultAccountId = ''
      }
      return
    }
    try {
      this.#applyPayload(JSON.parse(raw))
    } catch {
      this.#log('warn', 'weixin accounts file is corrupt; starting empty')
      await this.#quarantine()
      if (initial) {
        this.#accounts.clear()
        this.#defaultAccountId = ''
      }
    }
    await chmod(this.#file, 0o600).catch(() => {})
  }

  #applyPayload(payload) {
    if (!payload || typeof payload !== 'object') throw new TypeError('invalid accounts payload')
    const source = payload.accounts
    const accounts = new Map()
    if (Array.isArray(source)) {
      for (const entry of source) {
        const account = sanitizeAccount(entry)
        if (account) accounts.set(account.id, account)
      }
    } else if (source && typeof source === 'object') {
      for (const [key, entry] of Object.entries(source)) {
        const account = sanitizeAccount({ ...(entry ?? {}), id: entry?.id ?? key })
        if (account) accounts.set(account.id, account)
      }
    } else if (source !== undefined) {
      throw new TypeError('accounts must be an object or array')
    }
    this.#accounts = accounts
    const configured = firstString(payload.defaultAccountId, payload.default_account_id)
    this.#defaultAccountId =
      configured !== '' && accounts.has(configured) ? configured : (accounts.keys().next().value ?? '')
  }

  async #persist() {
    if (this.#file === null) return
    const dir = dirname(this.#file)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700).catch(() => {})
    const payload = {
      version: ACCOUNTS_VERSION,
      updatedAt: this.#now(),
      defaultAccountId: this.#defaultAccountId,
      accounts: Object.fromEntries([...this.#accounts.entries()].sort(([a], [b]) => a.localeCompare(b))),
    }
    const tmp = `${this.#file}.${process.pid}.${Date.now()}.${this.#writeSeq += 1}.tmp`
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => {})
    await rename(tmp, this.#file)
    await chmod(this.#file, 0o600).catch(() => {})
  }

  async #quarantine() {
    if (this.#file === null) return
    try {
      await rename(this.#file, `${this.#file}.corrupt-${this.#now()}`)
    } catch {
      // Best effort; a failed rename must not stop the plugin.
    }
  }
}

/** Convenience factory mirroring the other dsh-weixin modules. */
export function createAccountStore(options = {}) {
  return new AccountStore(options)
}
