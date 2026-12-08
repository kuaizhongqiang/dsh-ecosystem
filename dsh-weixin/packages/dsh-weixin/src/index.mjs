/**
 * Weixin host plugin for dsh (issue #68).
 *
 * This file is the integration point for the sibling dsh-weixin modules:
 *
 *   - accounts: multi-account bot tokens/cursors/context tokens (`accounts.json`, 0600)
 *   - poller: one abortable `getupdates` loop per account, `-14` → needs-login
 *   - inbound: normalize/decrypt media and persist the cursor after delivery
 *   - bridge: `ctx.agents` create/resume, preset mount, streaming events
 *   - outbound: the only sender (splitting/rate-limit/retry/undelivered)
 *   - notify: 24h-window proactive pushes
 *   - approval: agent-scoped `approval/request` answerer
 *   - commands: owner-only slash commands
 *   - tools: `wechat_*` tools for every dsh session + `wechat_login` fallback
 *   - cli: the `weixin-cli` connector account on the Plugins page
 *
 * The protocol layer (#67) is loaded lazily; while it is absent the plugin
 * still loads, keeps its state/tools/connector card, and reports
 * `protocol-unavailable` instead of failing the profile.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { Config, normalizeConfig } from './config.mjs'
import {
  ACCOUNT_STATUS,
  createAccountStore,
  maskPeerId,
} from './accounts.mjs'
import { createLogger, redactText } from './log.mjs'
import { PollerManager } from './poller.mjs'
import { loadProtocolLayer } from './protocol-loader.mjs'
import { SessionBridge, peerKey } from './bridge/index.mjs'
import { PeerStateStore, defaultStateFile, resolveDshHome } from './bridge/state.mjs'
import { createDedupeStore, processUpdates } from './inbound/index.mjs'
import { createOutboundMedia, createOutboundSender } from './outbound/index.mjs'
import { createNotifyService } from './notify.mjs'
import { createApprovalAnswerer } from './approval.mjs'
import {
  CommandRouter,
  accountIdOf,
  formatModelReply,
  formatNewSessionNotice,
  formatNotifyReply,
  formatPresetInfo,
  formatPresetReply,
  formatPresetResetReply,
  formatStopReply,
} from './commands.mjs'
import { AutoNewManager } from './autonew.mjs'
import { registerWeixinTools } from './tools.mjs'
import { registerLoginTool } from './login-tool.mjs'
import { registerCliAccount } from './cli.mjs'

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
export const version = PKG.version

export { Config }

/** Cordis plugin short name; also the settings namespace and connector key. */
export const name = 'weixin'

/**
 * Cordis resolves service properties only for injected services; accessing an
 * uninjected one throws (0.2.3-alpha.3: `cannot get property "agents" without
 * inject`). The web composition mounts all four, so the product declares them.
 */
export const inject = ['tools', 'agents', 'agentPresets', 'cliAccounts']

export const DEFAULT_RECONCILE_MS = 5_000
const DEFAULT_BOT_AGENT = `dsh-weixin/${version}`
const DEFAULT_CHANNEL_VERSION = '2.4.10'

/** A user-visible plugin failure with a stable code (never carries secrets). */
export class WeixinHostError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'WeixinHostError'
    this.code = String(code)
  }
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return ''
}

/** Split a canonical peer key; returns `{ accountId, peerUserId }`. */
function splitPeer(peer) {
  if (typeof peer !== 'string' || peer === '') return { accountId: '', peerUserId: '' }
  const index = peer.indexOf(':')
  if (index <= 0) return { accountId: '', peerUserId: peer }
  return { accountId: peer.slice(0, index), peerUserId: peer.slice(index + 1) }
}

function safeFileName(value) {
  const text = typeof value === 'string' ? value : ''
  return `${createHash('sha256').update(text).digest('hex').slice(0, 32)}-${text
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 40)}`
}

/**
 * A bridge view that only forwards events for one account. The outbound sender
 * and notify service are per-account; without this filter every account would
 * answer every peer's stream with its own token.
 */
function scopedBridge(bridge, accountId) {
  const prefix = `${accountId}:`
  return {
    on(event, handler) {
      return bridge.on(event, (payload) => {
        if (!payload || typeof payload !== 'object') return
        if (typeof payload.peer !== 'string' || !payload.peer.startsWith(prefix)) return
        handler(payload)
      })
    },
  }
}

function approvalReply(result) {
  if (!result || result.ok !== true) {
    switch (result?.status) {
      case 'not-owner':
        return '只有 owner 可以应答审批。'
      case 'replayed':
        return '该审批码已使用。'
      case 'wrong-code':
        return '审批码错误，操作已按拒绝处理。'
      case 'invalid-code':
        return '审批码无效或已过期。'
      default:
        return '审批应答未生效。'
    }
  }
  return result.status === 'approved' ? '已批准。' : '已拒绝。'
}

/**
 * The running Weixin host service. `createWeixinHost()` builds one; `apply()`
 * attaches it to the Cordis context.
 */
export class WeixinHost {
  #ctx
  #config
  #dshHome
  #logger
  #store
  #protocol
  #protocolRequested
  #bridge = null
  #approvals = null
  #autoNew = null
  #commands = null
  #pollers = null
  #reconcileTimer = null
  #reconcileMs
  #timers
  #started = false
  #closed = false
  #closing = null
  #syncChain = Promise.resolve()
  #senders = new Map()
  #notifies = new Map()
  #runtimes = new Map()
  #dedupes = new Map()
  #knownChats = new Map()
  #pollerStates = new Map()
  #reportedNeedsLogin = new Set()
  #failedNotices = new Set()
  #weixinToolsDisposer = null
  #loginDisposer = null
  #connectorDisposer = null
  #toolsKey = ''
  #loginFlow = null
  #loginState = { url: null, expiresAt: null, status: 'waiting' }
  #loginAbort = null
  #loginWait = null

  constructor(options = {}) {
    if (!options.ctx || typeof options.ctx !== 'object') {
      throw new TypeError('WeixinHost requires options.ctx')
    }
    this.#ctx = options.ctx
    this.#config = options.config
    this.#dshHome = resolveDshHome(options.dshHome)
    this.#logger =
      typeof options.logger === 'function'
        ? options.logger
        : createLogger({ dshHome: this.#dshHome, level: 'info' })
    this.#store =
      options.store ??
      createAccountStore({ dshHome: this.#dshHome, log: this.#logger })
    this.#protocol = options.protocol ?? null
    this.#protocolRequested = options.protocol !== undefined
    this.#timers = {
      setInterval: options.timers?.setInterval ?? setInterval,
      clearInterval: options.timers?.clearInterval ?? clearInterval,
      setTimeout: options.timers?.setTimeout ?? setTimeout,
      clearTimeout: options.timers?.clearTimeout ?? clearTimeout,
    }
    this.#reconcileMs =
      Number.isSafeInteger(options.reconcileMs) && options.reconcileMs > 0
        ? options.reconcileMs
        : DEFAULT_RECONCILE_MS
  }

  get store() {
    return this.#store
  }

  get bridge() {
    return this.#bridge
  }

  get protocolReady() {
    return this.#protocol !== null && this.#protocol !== undefined
  }

  /** Resolve the dsh service by Cordis name, tolerant of test fakes. */
  #service(serviceName) {
    const ctx = this.#ctx
    if (typeof ctx.get === 'function') {
      try {
        const value = ctx.get(serviceName)
        if (value !== undefined) return value
      } catch {
        // Fall back to the property below.
      }
    }
    return ctx[serviceName]
  }

  /** Load state, register tools/connector, and build the per-account runtimes. */
  async init() {
    const cfg = this.#snapshot()
    await mkdir(join(this.#dshHome, 'weixin'), { recursive: true, mode: 0o700 })
    await mkdir(cfg.workspace, { recursive: true, mode: 0o700 })
    await this.#store.load()
    await this.#loadKnownChats()

    this.#createBridge(cfg)
    this.#createPollers()
    this.#registerTools(cfg)
    this.#registerConnector()
    await this.#syncAccounts()
    return this
  }

  /** Start the protocol-dependent parts: pollers and the reconciliation timer. */
  async start() {
    if (this.#started || this.#closed) return this
    this.#started = true
    if (!this.#protocolRequested) {
      try {
        this.#protocol = await loadProtocolLayer()
      } catch (error) {
        this.#protocol = null
        this.#logger('warn', 'weixin protocol layer failed to load', {
          code: error?.code ?? 'ERROR',
        })
      }
    }
    if (!this.protocolReady) {
      this.#logger('info', 'weixin protocol layer is not installed yet (issue #67); pollers stay idle')
    }
    this.#bridge?.start()
    await this.#syncAccounts()
    // The protocol layer is ready now: retry records that the first sender
    // construction could not deliver (it ran before the layer was loaded).
    for (const runtime of this.#runtimes.values()) {
      void runtime.sender.retryUndelivered?.().catch((error) => {
        this.#logger('warn', 'weixin undelivered retry failed', {
          code: error?.code ?? 'ERROR',
        })
      })
    }
    if (this.#reconcileMs > 0) {
      this.#reconcileTimer = this.#timers.setInterval(() => {
        void this.reconcile().catch((error) => {
          this.#logger('warn', 'weixin reconcile failed', { code: error?.code ?? 'ERROR' })
        })
      }, this.#reconcileMs)
      this.#reconcileTimer?.unref?.()
    }
    return this
  }

  /** Re-read the account file (CLI login/logout), config `enabled`, and pollers. */
  async reconcile() {
    if (this.#closed) return
    await this.#store.reload()
    const cfg = this.#snapshot()
    this.#logger.setLevel?.(cfg.log.level)
    await this.#syncAccounts()
    if (this.#ctx.tools && typeof this.#ctx.tools.register === 'function') {
      this.#registerTools(cfg)
    }
  }

  /** Minimal in-memory status interface for later issues and `/status`. */
  status() {
    const cfg = this.#snapshot()
    return {
      enabled: cfg.enabled,
      protocol: this.protocolReady ? 'ready' : 'unavailable',
      accounts: this.#store.publicAccounts().map((account) => ({
        ...account,
        connection: this.#pollerStates.get(account.id)?.state ?? account.status,
      })),
      pollers: this.#pollers?.snapshots() ?? [],
      pending: [...this.#senders.values()].reduce((total, sender) => total + sender.pending(), 0),
    }
  }

  /**
   * Start or refresh the QR login (`wechat_login` fallback tool). Returns the
   * display link and the current status; the flow keeps running in the
   * background until it connects, fails, or the plugin unloads.
   *
   * @param {{refresh?: boolean, verifyCode?: string}} [input]
   */
  async login(input = {}) {
    try {
      if (!this.#protocol || typeof this.#protocol.createQrLogin !== 'function') {
        return {
          ok: false,
          status: 'protocol-unavailable',
          url: null,
          expiresAt: null,
          message: 'iLink 协议层（issue #67）尚未安装。',
        }
      }
      if (input.verifyCode) {
        if (!this.#loginFlow) {
          const started = await this.#startLogin()
          if (!started.ok) return started
        }
        try {
          this.#loginFlow.submitVerifyCode(input.verifyCode)
        } catch {
          return { ...this.#loginState, ok: false, status: 'error', message: '校验码格式不正确。' }
        }
        this.#driveLogin(this.#loginFlow)
        return { ok: true, ...this.#loginState }
      }
      if (input.refresh === true && this.#loginFlow) {
        const info = await this.#loginFlow.refresh()
        this.#loginState = {
          url: info.qrcodeImgContent,
          expiresAt: info.expiresAt,
          status: 'waiting',
        }
        this.#driveLogin(this.#loginFlow)
        return { ok: true, ...this.#loginState }
      }
      if (
        this.#loginFlow &&
        ['waiting', 'scaned', 'need_verifycode', 'connected'].includes(this.#loginState.status)
      ) {
        return { ok: true, ...this.#loginState }
      }
      return await this.#startLogin()
    } catch (error) {
      this.#logger('warn', 'weixin login failed to start', { code: error?.code ?? 'ERROR' })
      return {
        ok: false,
        status: 'error',
        url: null,
        expiresAt: null,
        message: redactText(error?.message ?? 'login failed').slice(0, 200),
      }
    }
  }

  close() {
    if (this.#closing) return this.#closing
    this.#closed = true
    if (this.#reconcileTimer !== null) {
      this.#timers.clearInterval(this.#reconcileTimer)
      this.#reconcileTimer = null
    }
    try {
      this.#loginAbort?.abort(new Error('plugin unloaded'))
    } catch {
      // ignore
    }
    this.#closing = (async () => {
      await this.#loginWait?.catch(() => {})
      await this.#syncChain.catch(() => {})
      await this.#pollers?.stopAll().catch(() => {})
      for (const dispose of [
        this.#weixinToolsDisposer,
        this.#loginDisposer,
        this.#connectorDisposer,
      ]) {
        try {
          dispose?.()
        } catch {
          // ignore
        }
      }
      this.#weixinToolsDisposer = null
      this.#loginDisposer = null
      this.#connectorDisposer = null
      await this.#bridge?.close().catch(() => {})
      for (const notify of this.#notifies.values()) {
        await notify.close().catch(() => {})
      }
      for (const sender of this.#senders.values()) {
        await this.#flushSender(sender)
        sender.close()
      }
      this.#notifies.clear()
      this.#senders.clear()
      this.#runtimes.clear()
      await this.#approvals?.close().catch(() => {})
      await this.#store.flush().catch(() => {})
      await Promise.allSettled([...this.#dedupes.values()].map((dedupe) => dedupe.flush()))
      if (typeof this.#logger.flush === 'function') {
        await this.#logger.flush().catch(() => {})
      }
    })()
    return this.#closing
  }

  #flushSender(sender) {
    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        this.#timers.clearTimeout(timer)
        resolve()
      }
      const timer = this.#timers.setTimeout(finish, 3000)
      timer?.unref?.()
      sender.flush().then(finish, finish)
    })
  }

  // -- setup --------------------------------------------------------------

  #snapshot() {
    return normalizeConfig(this.#config, { dshHome: this.#dshHome })
  }

  #createBridge(cfg) {
    if (typeof this.#ctx.agents !== 'object' || this.#ctx.agents === null) {
      this.#logger('info', 'weixin session bridge unavailable: ctx.agents is not mounted')
      return
    }
    this.#approvals = createApprovalAnswerer({
      send: (peer, text) => this.#sendText(peer, text),
      isOwner: (peer, fromUserId) => this.#store.isOwner(peer, fromUserId),
      timeoutMs: cfg.security.approvalTimeoutMs,
      maxAsksPerTurn: cfg.security.maxApprovalsPerTurn,
      dshHome: this.#dshHome,
      log: this.#logger,
    })

    // Every new agent needs an explicit route, otherwise the first turn fails
    // with `agent ... has no provider/model`. Resolve the deployment default and
    // let the configured `model` override only the model id.
    let agentOptions
    const defaultModel = this.#service('agentDefaultModel')
    let selection
    try {
      selection = defaultModel?.currentSelection?.()
    } catch {
      selection = undefined
    }
    // `provider` lets a deployment route WeChat turns to another provider route
    // (for example a free OpenRouter model) without changing the profile default.
    const provider = cfg.provider !== ''
      ? cfg.provider
      : (typeof selection?.provider === 'string' ? selection.provider : '')
    const modelId = cfg.model !== '' ? cfg.model : (typeof selection?.model === 'string' ? selection.model : '')
    if (provider !== '' && modelId !== '') {
      agentOptions = {
        provider,
        model: modelId,
        ...(typeof selection?.reasoningEffort === 'string'
          ? { reasoningEffort: selection.reasoningEffort }
          : {}),
      }
    } else {
      this.#logger('warn', 'weixin: no default model resolved; WeChat turns will fail until agentDefaultModel is configured')
    }

    this.#bridge = new SessionBridge({
      ctx: this.#ctx,
      stateFile: defaultStateFile(this.#dshHome),
      dshHome: this.#dshHome,
      cwd: cfg.workspace,
      presetId: cfg.defaultPreset,
      ...(agentOptions === undefined ? {} : { agentOptions }),
      idleTimeoutMs: cfg.flow.idleDisposeMinutes * 60_000,
      approval: this.#approvals,
      log: this.#logger,
    })
    this.#autoNew = new AutoNewManager({
      sessions: this.#bridge,
      sender: { sendText: (peer, text) => this.#sendText(peer, text) },
      config: cfg.flow,
      log: this.#logger,
      audit: (entry) => this.#logger('info', 'weixin auto-new', entry),
    })
    this.#commands = new CommandRouter({
      isOwner: (peer, fromUserId) => this.#store.isOwner(peer, fromUserId),
      sessions: this.#bridge,
      status: (peer) => this.#statusFacts(peer),
      audit: (entry) => this.#logger('info', 'weixin command audit', entry),
      log: this.#logger,
    })

    this.#bridge.on('session-recreated', (payload) => {
      void this.#sendText(
        payload.peer,
        `会话已重建（旧会话 ID ${payload.oldSessionId ?? '未知'}）`,
      ).catch(() => {})
    })
    this.#bridge.on('turn-idle', (payload) => {
      void this.#autoNew
        ?.afterTurn(payload.peer, {})
        .catch((error) => this.#logger('warn', 'weixin auto-new check failed', {
          code: error?.code ?? 'ERROR',
        }))
    })
  }

  #createPollers() {
    this.#pollers = new PollerManager({
      apiFactory: (account) => this.#apiFor(account),
      resolveAccount: (accountId) => this.#store.get(accountId),
      onBatch: (account, response) => this.#onBatch(account, response),
      onStaleToken: (account, error) => this.#onStaleToken(account, error),
      onStatus: (account, snapshot) => this.#onPollerStatus(account, snapshot),
      log: this.#logger,
      timers: this.#timers,
      now: () => Date.now(),
    })
  }

  #registerTools(cfg) {
    if (!this.#ctx.tools || typeof this.#ctx.tools.register !== 'function') {
      this.#logger('info', 'weixin tools unavailable: ctx.tools is not mounted')
      return
    }
    const key = JSON.stringify({
      enabled: cfg.enabled,
      workspace: cfg.workspace,
      mediaMaxBytes: cfg.security.mediaMaxBytes,
      windowMs: cfg.notify.windowMs,
    })
    if (key === this.#toolsKey && this.#weixinToolsDisposer !== null) return
    try {
      this.#weixinToolsDisposer?.()
    } catch {
      // Re-registration below replaces it; a failed dispose is harmless.
    }
    this.#weixinToolsDisposer = null
    const runtime = {
      accounts: async () =>
        this.#store.list().map((account) => {
          let lastInboundAt = null
          for (const at of Object.values(account.lastInboundAt ?? {})) {
            if (Number.isFinite(at) && (lastInboundAt === null || at > lastInboundAt)) lastInboundAt = at
          }
          return {
            // Tools need the raw peer id to send; they mask it before it
            // reaches the model (docs/010 §2).
            id: account.id,
            owner: account.owner === '' ? null : account.owner,
            label: account.label,
            status: this.#pollerStates.get(account.id)?.state ?? account.status,
            lastInboundAt,
            default: account.id === this.#store.defaultAccountId,
          }
        }),
      chats: async (accountId) => {
        const chats = this.#knownChats.get(accountId) ?? new Map()
        return [...chats.entries()].map(([peerUserId, lastActiveAt]) => ({
          peerUserId,
          lastActiveAt,
        }))
      },
      sendText: async (account, peerUserId, text) => {
        if (!this.#snapshot().enabled) {
          throw new WeixinHostError('DISABLED', '微信插件已关闭。')
        }
        if (this.#store.get(account.id)?.status === ACCOUNT_STATUS.NEEDS_LOGIN) {
          throw new WeixinHostError('NEEDS_LOGIN', '微信 token 失效，需重新扫码。')
        }
        const notify = this.#notifies.get(account.id)
        const peer = peerKey(account.id, peerUserId)
        if (notify) return notify.sendText(peer, text)
        return this.#sendText(peer, text)
      },
      sendMedia: async (account, peerUserId, media, options = {}) => {
        if (!this.#snapshot().enabled) {
          throw new WeixinHostError('DISABLED', '微信插件已关闭。')
        }
        if (this.#store.get(account.id)?.status === ACCOUNT_STATUS.NEEDS_LOGIN) {
          throw new WeixinHostError('NEEDS_LOGIN', '微信 token 失效，需重新扫码。')
        }
        const runtime = this.#runtimes.get(account.id)
        if (!runtime?.media) {
          throw new WeixinHostError(
            'PROTOCOL_UNAVAILABLE',
            '媒体出站需要 iLink 协议层（issue #67）。',
          )
        }
        if (media?.kind === 'voice') {
          throw new WeixinHostError(
            'VOICE_UNSUPPORTED',
            '语音出站仍是实验项（wav→silk 未验收）；请改为发送文件。',
          )
        }
        const source =
          typeof media?.path === 'string'
            ? { path: media.path }
            : typeof media?.url === 'string'
              ? { url: media.url }
              : null
        if (!source) throw new WeixinHostError('INVALID_MEDIA_SOURCE', '缺少 path 或 url。')
        const call = {
          ...source,
          toUserId: peerUserId,
          signal: options.signal,
        }
        let item
        if (media.kind === 'image') item = await runtime.media.uploadImage(call)
        else if (media.kind === 'video') item = await runtime.media.uploadVideo(call)
        else item = await runtime.media.uploadFile(call)
        const peer = peerKey(account.id, peerUserId)
        const notify = this.#notifies.get(account.id)
        if (notify) return notify.sendMedia(peer, item)
        return runtime.sender.sendMedia(peer, item)
      },
      pending: async (accountId) => this.#senders.get(accountId)?.pending() ?? 0,
      status: async (account) => {
        const poller = this.#pollerStates.get(account.id)
        const notify = this.#notifies.get(account.id)
        const window = notify?.window(account.owner ?? undefined)
        return {
          connection: poller?.state ?? this.#store.get(account.id)?.status,
          ...(Number.isFinite(window?.remainingMs) ? { windowRemainingMs: window.remainingMs } : {}),
          ...(Number.isFinite(window?.lastInboundAt)
            ? { lastInboundAt: window.lastInboundAt }
            : {}),
        }
      },
    }
    this.#weixinToolsDisposer = registerWeixinTools(this.#ctx, {
      runtime,
      config: {
        enabled: cfg.enabled,
        workspace: cfg.workspace,
        dshHome: this.#dshHome,
        mediaMaxBytes: cfg.security.mediaMaxBytes,
        windowMs: cfg.notify.windowMs,
      },
    })
    if (this.#loginDisposer === null) {
      this.#loginDisposer = registerLoginTool(this.#ctx, { host: this })
    }
    this.#toolsKey = key
  }

  #registerConnector() {
    const cliAccounts = this.#service('cliAccounts')
    if (!cliAccounts || typeof cliAccounts.register !== 'function') return
    try {
      const handle = registerCliAccount(this.#ctx, {
        store: this.#store,
        logger: this.#logger,
      })
      this.#connectorDisposer = () => {
        void handle?.dispose?.()
      }
    } catch (error) {
      this.#logger('warn', 'weixin connector account registration failed', {
        code: error?.code ?? 'ERROR',
      })
    }
  }

  async #loadKnownChats() {
    try {
      const peers = new PeerStateStore({ file: defaultStateFile(this.#dshHome), log: this.#logger })
      await peers.load()
      for (const [key, state] of await peers.entries()) {
        const { accountId, peerUserId } = splitPeer(key)
        if (accountId === '' || peerUserId === '') continue
        if (!this.#knownChats.has(accountId)) this.#knownChats.set(accountId, new Map())
        this.#knownChats
          .get(accountId)
          .set(peerUserId, Number.isFinite(state.lastActiveAt) ? state.lastActiveAt : 0)
      }
    } catch (error) {
      this.#logger('warn', 'weixin known-chat load failed', { code: error?.code ?? 'ERROR' })
    }
    for (const account of this.#store.list()) {
      if (account.owner === '') continue
      if (!this.#knownChats.has(account.id)) this.#knownChats.set(account.id, new Map())
      const chats = this.#knownChats.get(account.id)
      if (!chats.has(account.owner)) chats.set(account.owner, 0)
    }
  }

  // -- accounts and transports -------------------------------------------

  #apiFor(account) {
    if (!this.#protocol || typeof this.#protocol.createIlinkApi !== 'function') return null
    try {
      return this.#protocol.createIlinkApi({
        logger: this.#logger,
        accountId: account.id,
        baseUrl: account.baseurl || undefined,
        token: account.botToken,
        channelVersion: account.channelVersion || DEFAULT_CHANNEL_VERSION,
        botAgent: DEFAULT_BOT_AGENT,
      })
    } catch (error) {
      this.#logger('warn', 'weixin protocol client creation failed', {
        account: maskPeerId(account.id),
        code: error?.code ?? 'ERROR',
      })
      return null
    }
  }

  #unavailableApi() {
    const fail = () => {
      throw new WeixinHostError('PROTOCOL_UNAVAILABLE', 'iLink 协议层（issue #67）尚未安装。')
    }
    return { getUpdates: fail, sendMessage: fail, sendTyping: fail }
  }

  async #ensureAccount(account) {
    const cfg = this.#snapshot()
    const existing = this.#runtimes.get(account.id)
    const fingerprint = [
      account.botToken,
      account.baseurl,
      account.owner,
      account.channelVersion,
      JSON.stringify({
        streaming: cfg.streaming,
        notify: cfg.notify,
        mediaMaxBytes: cfg.security.mediaMaxBytes,
        enabled: cfg.enabled,
      }),
      // The protocol layer loads asynchronously after construction; a runtime
      // built before it is ready holds the unavailable API. Including readiness
      // in the fingerprint rebuilds that runtime once the layer is available.
      this.protocolReady ? 'protocol' : 'protocol-pending',
    ].join('\u0000')
    if (existing?.fingerprint === fingerprint) {
      if (account.status === ACCOUNT_STATUS.CONNECTED) existing.sender.clearStaleToken()
      return
    }
    if (existing) await this.#disposeRuntime(account.id)

    const contextTokens = new Map(Object.entries(account.contextTokens ?? {}))
    const barePeer = (peer) => {
      const parsed = splitPeer(peer)
      return parsed.accountId === account.id ? parsed.peerUserId : peer
    }
    const descriptor = {
      ...account,
      id: account.id,
      owner: account.owner,
      channelVersion: account.channelVersion || DEFAULT_CHANNEL_VERSION,
      botAgent: DEFAULT_BOT_AGENT,
      baseUrl: account.baseurl,
      botToken: account.botToken,
      contextTokens,
      getContextToken: (peer) => contextTokens.get(barePeer(peer)) ?? null,
      setContextToken: (peer, token) => {
        if (typeof token !== 'string' || token === '') return
        const key = barePeer(peer)
        contextTokens.set(key, token)
        void this.#store.setContextToken(account.id, key, token).catch((error) => {
          this.#logger('warn', 'weixin context_token persist failed', {
            code: error?.code ?? 'ERROR',
          })
        })
      },
    }

    const api = this.#apiFor(account) ?? this.#unavailableApi()
    const media =
      typeof api.getUploadUrl === 'function'
        ? createOutboundMedia({
            api,
            account: descriptor,
            maxBytes: cfg.security.mediaMaxBytes,
            logger: this.#logger,
          })
        : null
    const sender = createOutboundSender({
      account: descriptor,
      api,
      logger: this.#logger,
      limits: {
        streaming: {
          enabled: cfg.streaming.enabled,
          minIntervalMs: cfg.streaming.minIntervalMs,
          maxChunksPerTurn: cfg.streaming.maxChunksPerTurn,
          placeholderAfterMs: cfg.streaming.placeholderAfterMs,
        },
      },
    })
    const notify = createNotifyService({
      account: { id: account.id, owner: account.owner },
      sender,
      lastInboundAt: (peer) => this.#store.lastInboundAt(peer),
      dshHome: this.#dshHome,
      stateFile: join(
        this.#dshHome,
        'weixin',
        'notify',
        `${safeFileName(account.id)}.json`,
      ),
      config: {
        enabled: cfg.enabled,
        windowMs: cfg.notify.windowMs,
        onTurnEnd: cfg.notify.onTurnEnd,
        onError: cfg.notify.onError,
        summaryOnNextInbound: cfg.notify.summaryOnNextInbound,
        summaryMaxRecords: cfg.notify.summaryMaxRecords,
        summaryMaxChars: cfg.notify.summaryMaxChars,
        quietHours: cfg.notify.quietHours,
      },
      logger: this.#logger,
    })
    await notify.ready()

    if (this.#bridge) {
      sender.attachBridge(scopedBridge(this.#bridge, account.id))
      notify.attachBridge(scopedBridge(this.#bridge, account.id))
      notify.attachContext(this.#ctx)
    }
    sender.on('stale-token', () => {
      void this.#onStaleToken(account, { code: '-14', message: 'token invalid' })
    })
    sender.on('send-failed', (payload) => {
      this.#logger('warn', 'weixin outbound send failed', {
        account: maskPeerId(account.id),
        code: payload?.error?.code ?? payload?.code ?? 'SEND_FAILED',
      })
    })

    this.#senders.set(account.id, sender)
    this.#notifies.set(account.id, notify)
    this.#runtimes.set(account.id, {
      fingerprint,
      sender,
      notify,
      contextTokens,
      api,
      media,
      account: descriptor,
    })
  }

  async #disposeRuntime(accountId) {
    const runtime = this.#runtimes.get(accountId)
    if (!runtime) return
    this.#runtimes.delete(accountId)
    this.#senders.delete(accountId)
    this.#notifies.delete(accountId)
    await runtime.notify.close().catch(() => {})
    runtime.sender.close()
  }

  #dedupeFor(accountId) {
    let dedupe = this.#dedupes.get(accountId)
    if (!dedupe) {
      dedupe = createDedupeStore({
        file: join(this.#dshHome, 'weixin', 'dedupe', `${safeFileName(accountId)}.json`),
        log: this.#logger,
      })
      this.#dedupes.set(accountId, dedupe)
    }
    return dedupe
  }

  #syncAccounts() {
    const run = async () => {
      if (this.#closed) return
      const cfg = this.#snapshot()
      const accounts = this.#store.list()
      const ids = new Set(accounts.map((account) => account.id))
      for (const id of [...this.#runtimes.keys()]) {
        if (!ids.has(id)) await this.#disposeRuntime(id)
      }
      for (const account of accounts) await this.#ensureAccount(account)

      const eligible = cfg.enabled
        ? accounts.filter(
            (account) =>
              account.botToken !== '' &&
              account.status !== ACCOUNT_STATUS.NEEDS_LOGIN &&
              account.status !== ACCOUNT_STATUS.DISABLED,
          )
        : []
      if (this.#bridge) await this.#pollers.sync(eligible)
      else await this.#pollers.stopAll()
    }
    const next = this.#syncChain.then(run, run)
    this.#syncChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  #onPollerStatus(account, snapshot) {
    if (!account || typeof account.id !== 'string') return
    this.#pollerStates.set(account.id, snapshot)
    const current = this.#store.get(account.id)
    if (!current) return
    if (snapshot.state === 'connected') {
      this.#reportedNeedsLogin.delete(account.id)
      this.#senders.get(account.id)?.clearStaleToken()
      if (current.status !== ACCOUNT_STATUS.CONNECTED) {
        void this.#store.setStatus(account.id, ACCOUNT_STATUS.CONNECTED).catch(() => {})
      }
    } else if (snapshot.state === 'error' && current.status !== ACCOUNT_STATUS.ERROR) {
      void this.#store
        .setStatus(account.id, ACCOUNT_STATUS.ERROR, snapshot.lastError)
        .catch(() => {})
    }
  }

  async #onStaleToken(account, error) {
    if (!account || typeof account.id !== 'string') return
    if (this.#reportedNeedsLogin.has(account.id)) return
    this.#reportedNeedsLogin.add(account.id)
    this.#logger('warn', 'weixin account needs a new scan (-14)', {
      account: maskPeerId(account.id),
      code: error?.code ?? '-14',
    })
    await this.#store
      .setStatus(account.id, ACCOUNT_STATUS.NEEDS_LOGIN, {
        code: error?.code ?? '-14',
        message: 'token 失效，需重新扫码',
      })
      .catch(() => {})
    await this.#pollers?.stop(account.id).catch(() => {})
  }

  // -- inbound ------------------------------------------------------------

  async #onBatch(account, response) {
    const accountId = account.id
    await processUpdates(this.#filterUpdates(accountId, response), {
      accountId,
      cursor: { set: (buffer) => this.#store.setCursor(accountId, buffer) },
      dedupe: this.#dedupeFor(accountId),
      dshHome: this.#dshHome,
      maxBytes: this.#snapshot().security.mediaMaxBytes,
      cdnBaseUrl: undefined,
      log: (level, message, meta) =>
        this.#logger(level ?? 'warn', `weixin inbound: ${message}`, meta),
      onMessage: (message) => this.#handleInbound(accountId, message),
    })
  }

  /**
   * Drop non-allowlisted senders before the inbound pipeline resolves media:
   * a stranger's image must not be downloaded into the media directory just to
   * be discarded afterwards (003 §2). The cursor still advances.
   */
  #filterUpdates(accountId, response) {
    if (!response || typeof response !== 'object' || !Array.isArray(response.msgs)) return response
    const cfg = this.#snapshot()
    const keep = []
    for (const raw of response.msgs) {
      const fromUserId = firstString(raw?.from_user_id, raw?.fromUserId)
      if (fromUserId === '') continue
      const owner = this.#store.isOwner(accountId, fromUserId)
      const allowed =
        owner ||
        cfg.security.allowlist.includes(fromUserId) ||
        cfg.security.allowlist.includes(peerKey(accountId, fromUserId))
      if (allowed) {
        keep.push(raw)
      } else {
        this.#logger('info', 'weixin inbound dropped before media: peer is not allowlisted', {
          account: maskPeerId(accountId),
          peer: maskPeerId(fromUserId),
        })
      }
    }
    return keep.length === response.msgs.length ? response : { ...response, msgs: keep }
  }

  async #handleInbound(accountId, message) {
    const fromUserId = typeof message?.fromUserId === 'string' ? message.fromUserId : ''
    if (fromUserId === '') return
    const cfg = this.#snapshot()
    const peer = peerKey(accountId, fromUserId)
    const isOwner = this.#store.isOwner(accountId, fromUserId)
    const allowed =
      isOwner ||
      cfg.security.allowlist.includes(fromUserId) ||
      cfg.security.allowlist.includes(peer)
    if (!allowed) {
      this.#logger('info', 'weixin inbound dropped: peer is not allowlisted', {
        account: maskPeerId(accountId),
        peer: maskPeerId(fromUserId),
      })
      return
    }

    await this.#store.markInbound(accountId, fromUserId).catch(() => {})
    if (typeof message.contextToken === 'string' && message.contextToken !== '') {
      await this.#store
        .setContextToken(accountId, fromUserId, message.contextToken)
        .catch(() => {})
      // The sender keeps a synchronous map; mirror the inbound token so the
      // next reply uses it without waiting for a disk round-trip.
      this.#runtimes.get(accountId)?.contextTokens?.set(fromUserId, message.contextToken)
    }
    if (!this.#knownChats.has(accountId)) this.#knownChats.set(accountId, new Map())
    this.#knownChats.get(accountId).set(fromUserId, Date.now())

    const notify = this.#notifies.get(accountId)
    if (notify) {
      try {
        notify.markInbound(peer, Date.now())
        await notify.deliverPending(peer)
      } catch (error) {
        this.#logger('warn', 'weixin pending summary failed', {
          code: error?.code ?? 'ERROR',
        })
      }
    }

    try {
      const text = typeof message.body === 'string' ? message.body : ''
      const decision = this.#commands
        ? await this.#commands.handle({ peer, fromUserId, text })
        : { kind: 'message' }
      if (decision.kind === 'reply') {
        await this.#sendText(peer, decision.text)
        return
      }
      if (decision.kind === 'action') {
        await this.#applyCommand(peer, decision)
        return
      }
      if (decision.kind === 'dropped') {
        this.#logger('info', 'weixin command dropped', {
          peer: maskPeerId(fromUserId),
          reason: decision.reason,
        })
        return
      }
      if (!this.#bridge) {
        throw new WeixinHostError('BRIDGE_UNAVAILABLE', '会话桥未就绪。')
      }
      await this.#autoNew?.checkBeforeDeliver(peer)
      await this.#bridge.deliverInbound(message)
    } catch (error) {
      this.#logger('error', 'weixin inbound delivery failed', {
        peer: maskPeerId(fromUserId),
        code: error?.code ?? 'ERROR',
      })
      const id = typeof message.id === 'string' ? message.id : ''
      if (id === '' || !this.#failedNotices.has(id)) {
        if (id !== '') this.#failedNotices.add(id)
        await this.#sendText(peer, '会话初始化失败，请稍后重试。').catch(() => {})
      }
      // Re-throw so the cursor is not committed; the poller retries the batch.
      throw error
    }
  }

  async #applyCommand(peer, decision) {
    if (decision.action === 'session/new') {
      const result = await this.#bridge?.rotate(peer, { reason: 'manual' })
      if (result) await this.#sendText(peer, formatNewSessionNotice(result))
      return
    }
    if (decision.action === 'session/stop') {
      const stopped = (await this.#bridge?.stop(peer)) === true
      await this.#sendText(peer, formatStopReply(stopped))
      return
    }
    if (decision.action === 'session/model') {
      await this.#bridge?.setModel(peer, decision.model)
      await this.#sendText(peer, formatModelReply(decision.model))
      return
    }
    if (decision.action === 'session/preset') {
      const cfg = this.#snapshot()
      if (decision.mode === 'info') {
        const mapping = await this.#bridge?.state(peer)
        const registry = this.#service('agentPresets')
        let presets = []
        try {
          presets = (await registry?.list?.()) ?? []
        } catch {
          presets = []
        }
        await this.#sendText(
          peer,
          formatPresetInfo({
            // `sessionPreset` = preset the running session records; `presetId` =
            // the peer's choice for the next session (issue #93).
            session: mapping?.sessionPreset ?? mapping?.presetId ?? '',
            override:
              typeof mapping?.presetId === 'string' &&
              mapping.presetId !== '' &&
              mapping.presetId !== cfg.defaultPreset
                ? mapping.presetId
                : '',
            configured: cfg.defaultPreset,
            presets,
          }),
        )
        return
      }
      if (decision.mode === 'reset') {
        await this.#bridge?.setPreset(peer, '')
        await this.#sendText(peer, formatPresetResetReply(cfg.defaultPreset))
        return
      }
      await this.#bridge?.setPreset(peer, decision.presetId)
      await this.#sendText(peer, formatPresetReply(decision.presetId))
      return
    }
    if (decision.action === 'notify/set') {
      const notify = this.#notifies.get(accountIdOf(peer))
      if (notify) await notify.setTurnEndNotify(peer, decision.enabled === true)
      await this.#sendText(peer, formatNotifyReply(decision.enabled === true))
      return
    }
    if (decision.action === 'approval/answer') {
      const result = await this.#approvals?.answer({
        peer,
        fromUserId: splitPeer(peer).peerUserId,
        decision: decision.decision,
        code: decision.code,
      })
      await this.#sendText(peer, approvalReply(result))
      return
    }
    this.#logger('warn', 'weixin command action is not wired', {
      action: decision.action,
      peer: maskPeerId(peer),
    })
  }

  // -- outbound -----------------------------------------------------------

  async #sendText(peer, text) {
    const cfg = this.#snapshot()
    if (!cfg.enabled) throw new WeixinHostError('DISABLED', '微信插件已关闭。')
    const accountId = accountIdOf(peer)
    const account = this.#store.get(accountId)
    if (!account) throw new WeixinHostError('NO_ACCOUNT', `未知账号：${accountId}`)
    if (account.status === ACCOUNT_STATUS.NEEDS_LOGIN) {
      throw new WeixinHostError('NEEDS_LOGIN', '微信 token 失效，需重新扫码。')
    }
    const sender = this.#senders.get(accountId)
    if (!sender) throw new WeixinHostError('NO_SENDER', `账号 ${accountId} 尚未就绪。`)
    return sender.sendText(peer, text)
  }

  #statusFacts(peer) {
    const accountId = accountIdOf(peer)
    const poller = this.#pollerStates.get(accountId)
    const notify = this.#notifies.get(accountId)
    const window = notify?.window(peer)
    return {
      accountStatus: poller?.state ?? this.#store.get(accountId)?.status ?? 'unknown',
      ...(Number.isFinite(window?.remainingMs) ? { windowRemainingMs: window.remainingMs } : {}),
    }
  }

  // -- login --------------------------------------------------------------

  async #startLogin() {
    if (!this.#protocol || typeof this.#protocol.createQrLogin !== 'function') {
      return {
        ok: false,
        status: 'protocol-unavailable',
        url: null,
        expiresAt: null,
        message: 'iLink 协议层（issue #67）尚未安装。',
      }
    }
    const flow = this.#protocol.createQrLogin({ logger: this.#logger })
    const info = await flow.start({ localTokenList: this.#store.tokens() })
    this.#loginFlow = flow
    this.#loginState = {
      url: info.qrcodeImgContent,
      expiresAt: info.expiresAt,
      status: 'waiting',
    }
    this.#driveLogin(flow)
    return { ok: true, ...this.#loginState }
  }

  #driveLogin(flow) {
    this.#loginAbort?.abort(new Error('new login attempt'))
    const controller = new AbortController()
    this.#loginAbort = controller
    this.#loginWait = (async () => {
      const result = await flow.wait({
        timeoutMs: 8 * 60 * 1000,
        signal: controller.signal,
        onQrCode: (info) => {
          if (typeof info?.qrcodeImgContent === 'string') {
            this.#loginState = {
              url: info.qrcodeImgContent,
              expiresAt: Number.isFinite(info.expiresAt) ? info.expiresAt : null,
              status: 'waiting',
            }
          }
        },
        onStatus: (event) => {
          if (typeof event?.status === 'string') {
            const status = event.status === 'wait' ? 'waiting' : event.status
            this.#loginState = { ...this.#loginState, status }
          }
        },
      })
      if (result.connected === true) {
        await this.#storeConnected(result)
      } else if (result.reason === 'need_verifycode') {
        this.#loginState = { ...this.#loginState, status: 'need_verifycode' }
      } else if (result.reason !== 'aborted') {
        this.#loginState = { ...this.#loginState, status: result.reason ?? 'error' }
        if (result.error) {
          this.#logger('warn', 'weixin QR login failed', {
            code: result.error?.code ?? 'ERROR',
          })
        }
      }
    })().catch((error) => {
      this.#loginState = { ...this.#loginState, status: 'error' }
      this.#logger('warn', 'weixin QR login task failed', { code: error?.code ?? 'ERROR' })
    })
    return this.#loginWait
  }

  async #storeConnected(result) {
    const credentials = result.credentials ?? {}
    const existing = this.#store.getByBotId(credentials.botId)
    if (result.alreadyConnected === true && credentials.botToken === undefined && existing) {
      await this.#store.upsert({ id: existing.id, status: ACCOUNT_STATUS.CONNECTED })
    } else if (typeof credentials.botToken === 'string' && credentials.botToken !== '') {
      await this.#store.upsert({
        id: credentials.botId,
        botId: credentials.botId,
        botToken: credentials.botToken,
        baseurl: credentials.baseUrl,
        owner: credentials.userId,
        status: ACCOUNT_STATUS.CONNECTED,
        label: existing?.label,
        channelVersion: existing?.channelVersion,
        default: true,
      })
    } else if (existing) {
      await this.#store.upsert({ id: existing.id, status: ACCOUNT_STATUS.CONNECTED })
    }
    await this.#store.flush()
    this.#reportedNeedsLogin.delete(credentials.botId)
    this.#loginState = { ...this.#loginState, status: 'connected' }
    await this.#syncAccounts()
    this.#logger('info', 'weixin account connected', {
      account: maskPeerId(credentials.botId || ''),
    })
  }
}

/**
 * Build the host service. Exposed separately from `apply()` so tests and later
 * issues can construct it without a full dsh profile.
 */
export async function createWeixinHost(options = {}) {
  const dshHome = resolveDshHome(options.dshHome)
  const host = new WeixinHost({ ...options, dshHome })
  try {
    await host.init()
    return host
  } catch (error) {
    await host.close().catch(() => {})
    throw error
  }
}

/**
 * Cordis entry point.
 *
 * Failures are contained: a broken account file or a missing protocol layer
 * must not keep the rest of the profile from starting.
 */
export async function apply(ctx, config) {
  let host
  try {
    const dshHome = resolveDshHome()
    const cfg = normalizeConfig(config, { dshHome })
    const logger = createLogger({ dshHome, level: cfg.log.level })
    host = await createWeixinHost({ ctx, config, dshHome, logger })
    if (typeof ctx.provide === 'function') {
      try {
        ctx.provide('weixin', host)
      } catch (error) {
        logger('warn', 'weixin service registration failed', { code: error?.code ?? 'ERROR' })
      }
    }
    ctx.effect(() => () => host.close(), 'dsh-weixin: service lifecycle')
    await host.start()
  } catch (error) {
    try {
      host?.close()
    } catch {
      // ignore
    }
    const message = redactText(error?.message ?? 'weixin plugin failed to start')
    process.stderr.write(`[dsh-weixin] failed to start: ${message}\n`)
  }
}
