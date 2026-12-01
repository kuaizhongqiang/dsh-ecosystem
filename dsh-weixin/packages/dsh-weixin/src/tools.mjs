/**
 * Native Weixin tools for every dsh session (issue #74, docs/010-tools.md).
 *
 * The four tools are registered through `ctx.tools`, so any dsh agent sees
 * them. This module owns the safety checks that must not live in a model
 * prompt: default-to-owner recipient resolution, known-chat enforcement,
 * realpath media whitelisting, media size limits, and credential scanning.
 *
 * It never sends an iLink request. Sending is #71's OutboundSender and media
 * upload is #72; the plugin index (#68) adapts both into the `runtime` object
 * documented in docs/010-tools.md. Keeping this layer dependency-free means it
 * can be unit-tested without the harness or the network.
 */

import { realpath, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveDshHome } from './bridge/state.mjs'

export const TOOL_NAMES = Object.freeze([
  'wechat_send_text',
  'wechat_send_media',
  'wechat_list_chats',
  'wechat_status',
])

export const DEFAULT_MEDIA_MAX_BYTES = 25 * 1024 * 1024
export const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000
export const MAX_LISTED_CHATS = 20
export const MEDIA_KINDS = Object.freeze(['image', 'file', 'video', 'voice'])

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.heic'])
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv'])
const VOICE_EXTENSIONS = new Set(['.wav', '.silk', '.mp3', '.ogg', '.m4a', '.amr'])

/** Common credential shapes that must not leave the machine (003 §6). */
const SECRET_PATTERNS = Object.freeze([
  Object.freeze({ code: 'API_KEY', re: /\bsk-[A-Za-z0-9_-]{16,}\b/ }),
  Object.freeze({ code: 'BEARER_TOKEN', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i }),
  Object.freeze({ code: 'PRIVATE_KEY', re: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/ }),
  Object.freeze({
    code: 'WECHAT_TOKEN',
    re: /\bbot_token\s*[:=]\s*["']?[A-Za-z0-9._-]{16,}/i,
  }),
])

/** A rejection the model is meant to see; surfaced as a tool-call error. */
export class WeixinToolError extends Error {
  /**
   * @param {string} code - stable, machine-readable error code.
   * @param {string} message - redacted explanation; never includes the recipient id.
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'WeixinToolError'
    this.code = String(code)
  }
}

/**
 * Build the four definitions without registering them.
 *
 * @param {object} options
 * @param {object} options.runtime - injected account/send view (docs/010-tools.md §2).
 * @param {object} [options.config] - plugin settings subset (docs/010-tools.md §2).
 * @returns {object[]} registry-ready tool definitions, in TOOL_NAMES order.
 */
export function createWeixinTools(options = {}) {
  const runtime = options.runtime
  if (!runtime || typeof runtime !== 'object') {
    throw new TypeError('createWeixinTools requires options.runtime')
  }
  for (const method of ['accounts', 'chats', 'sendText', 'sendMedia', 'pending']) {
    if (typeof runtime[method] !== 'function') {
      throw new TypeError(`createWeixinTools requires runtime.${method}()`)
    }
  }
  if (runtime.status !== undefined && typeof runtime.status !== 'function') {
    throw new TypeError('createWeixinTools runtime.status must be a function when present')
  }
  const config = normalizeConfig(options.config)

  return [
    defineTool({
      name: 'wechat_send_text',
      description:
        'Send a text message to a known Weixin chat. Defaults to the account owner.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', description: 'Message text.' },
          to: {
            type: 'string',
            description: 'Known chat id, or "owner" (default: owner).',
          },
          account: { type: 'string', description: 'Account id (default: configured account).' },
        },
        required: ['text'],
      },
      output: SEND_OUTPUT,
      async execute(args, exec) {
        const input = objectArgs(args, ['text', 'to', 'account'])
        const text = nonEmptyString(input.text, 'text')
        ensureEnabled(config)
        assertNoSecrets(config, text)
        const account = await resolveAccount(runtime, input.account)
        const toUserId = await resolveRecipient(runtime, account, input.to)
        throwIfAborted(exec?.signal)
        const result = await runtime.sendText(account, toUserId, text, { signal: exec?.signal })
        return normalizeSendResult(result)
      },
      render: renderSendResult,
    }),
    defineTool({
      name: 'wechat_send_media',
      description:
        'Send a local file or URL to a known Weixin chat as an image, file, video or voice message. '
        + 'Local paths must be inside the workspace, DSH_HOME, or the system temp directory.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Local file path (absolute, or relative to the workspace).' },
          url: { type: 'string', description: 'HTTP(S) media URL, as an alternative to path.' },
          kind: {
            type: 'string',
            enum: [...MEDIA_KINDS],
            description: 'Media kind; inferred from the extension when omitted.',
          },
          to: {
            type: 'string',
            description: 'Known chat id, or "owner" (default: owner).',
          },
          account: { type: 'string', description: 'Account id (default: configured account).' },
        },
      },
      output: SEND_OUTPUT,
      async execute(args, exec) {
        const input = objectArgs(args, ['path', 'url', 'kind', 'to', 'account'])
        ensureEnabled(config)
        const account = await resolveAccount(runtime, input.account)
        const toUserId = await resolveRecipient(runtime, account, input.to)
        const media = await resolveMedia(input, config, exec?.signal)
        throwIfAborted(exec?.signal)
        const result = await runtime.sendMedia(account, toUserId, media, { signal: exec?.signal })
        return normalizeSendResult(result)
      },
      render: renderSendResult,
    }),
    defineTool({
      name: 'wechat_list_chats',
      description:
        'List up to 20 recently active Weixin chats with masked ids and last activity.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: CHATS_OUTPUT,
      async execute(args) {
        objectArgs(args, [])
        const accounts = await readAccounts(runtime)
        const rows = await collectChats(runtime, accounts)
        const chats = rows.slice(0, MAX_LISTED_CHATS).map((row) => ({
          account: row.account,
          peer: maskPeerId(row.peerUserId),
          isOwner: row.isOwner,
          lastActiveAt: row.lastActiveAt,
        }))
        return { count: chats.length, chats }
      },
      render: renderChats,
    }),
    defineTool({
      name: 'wechat_status',
      description:
        'Show Weixin account connection state, 24h push window remaining, and outbound queue length.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: STATUS_OUTPUT,
      async execute(args) {
        objectArgs(args, [])
        const accounts = await readAccounts(runtime)
        const now = config.now()
        const rows = []
        for (const account of accounts) {
          const override =
            typeof runtime.status === 'function'
              ? await runtime.status(account)
              : undefined
          const lastInboundAt = finiteOrNull(override?.lastInboundAt) ?? account.lastInboundAt
          let windowRemainingMs = finiteOrNull(override?.windowRemainingMs)
          if (windowRemainingMs === null && lastInboundAt !== null) {
            windowRemainingMs = Math.max(0, lastInboundAt + config.windowMs - now)
          }
          if (windowRemainingMs !== null) windowRemainingMs = Math.max(0, Math.floor(windowRemainingMs))
          const pending = await runtime.pending(account.id)
          rows.push({
            id: account.id,
            label: account.label,
            status:
              typeof override?.connection === 'string' && override.connection !== ''
                ? override.connection
                : account.status,
            owner: account.owner === null ? null : maskPeerId(account.owner),
            lastInboundAt,
            windowRemainingMs,
            queueLength:
              Number.isSafeInteger(pending) && pending >= 0 ? pending : 0,
          })
        }
        return { enabled: config.enabled, accounts: rows }
      },
      render: renderStatus,
    }),
  ]
}

/**
 * Register the four tools on a plugin context. Registration is scope-global
 * (`ctx.tools`), which is what makes them visible to every dsh session.
 *
 * @param {object} ctx - plugin context with `tools.register`.
 * @param {object} options - same options as createWeixinTools().
 * @returns {() => void} idempotent disposer.
 */
export function registerWeixinTools(ctx, options = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('registerWeixinTools requires ctx.tools.register')
  }
  const defs = createWeixinTools(options)
  const disposers = []
  try {
    for (const def of defs) disposers.push(ctx.tools.register(def))
  } catch (err) {
    disposeAll(disposers)
    throw err
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    disposeAll(disposers)
  }
}

/** Mask the local part of an iLink peer id, keeping only a short prefix. */
export function maskPeerId(peerUserId) {
  if (typeof peerUserId !== 'string' || peerUserId === '') return ''
  const at = peerUserId.indexOf('@')
  const local = at > 0 ? peerUserId.slice(0, at) : peerUserId
  const domain = at > 0 ? peerUserId.slice(at) : ''
  return `${local.slice(0, Math.min(4, local.length))}***${domain}`
}

// -- tool plumbing --------------------------------------------------------

const SEND_OUTPUT = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    messageId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    messageIds: { type: 'array', items: { type: 'string' } },
    segments: { type: 'integer' },
    delivered: { type: 'integer' },
    queued: { type: 'integer' },
    error: {
      type: 'object',
      additionalProperties: false,
      required: ['code', 'message'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
      },
    },
  },
  required: ['ok', 'messageId', 'messageIds', 'segments', 'delivered', 'queued'],
})

const CHATS_OUTPUT = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['count', 'chats'],
  properties: {
    count: { type: 'integer' },
    chats: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['account', 'peer', 'isOwner', 'lastActiveAt'],
        properties: {
          account: { type: 'string' },
          peer: { type: 'string' },
          isOwner: { type: 'boolean' },
          lastActiveAt: { type: 'integer' },
        },
      },
    },
  },
})

const STATUS_OUTPUT = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['enabled', 'accounts'],
  properties: {
    enabled: { type: 'boolean' },
    accounts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label', 'status', 'owner', 'lastInboundAt', 'windowRemainingMs', 'queueLength'],
        properties: {
          id: { type: 'string' },
          label: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          status: { type: 'string' },
          owner: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          lastInboundAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          windowRemainingMs: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          queueLength: { type: 'integer' },
        },
      },
    },
  },
})

/**
 * Build a plain registry-ready ToolDefinition. `defineTool` from
 * `@deepseek-ai/dsh-tools` is not imported so this module stays loadable in
 * the plugin's self-contained bundle and in `node --test` without installs;
 * argument validation is performed here before the body runs.
 */
function defineTool({ name, description, parameters, output, execute, render }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: output,
      render: (_args, value) => [{ type: 'text', text: render(value) }],
    },
    async execute(args, exec) {
      return execute(args, exec)
    },
    isConcurrencySafe: () => true,
  }
}

function disposeAll(disposers) {
  while (disposers.length > 0) {
    const dispose = disposers.pop()
    try {
      dispose()
    } catch {
      // A failed dispose must not prevent the remaining registrations from
      // being removed.
    }
  }
}

function objectArgs(raw, allowed) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WeixinToolError('INVALID_ARGUMENTS', 'tool arguments must be an object')
  }
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new WeixinToolError('INVALID_ARGUMENTS', `unknown argument: ${key}`)
    }
  }
  return raw
}

function nonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new WeixinToolError('INVALID_ARGUMENTS', `${field} must be a non-empty string`)
  }
  return value
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? Math.floor(value) : null
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const reason = signal.reason
    if (reason instanceof Error) throw reason
    const err = new Error('operation aborted')
    err.name = 'AbortError'
    throw err
  }
}

// -- config ---------------------------------------------------------------

function normalizeConfig(config) {
  if (config !== undefined && (config === null || typeof config !== 'object')) {
    throw new TypeError('tools config must be an object when provided')
  }
  const value = config ?? {}
  const dshHome =
    typeof value.dshHome === 'string' && value.dshHome.trim() !== ''
      ? resolve(value.dshHome)
      : resolveDshHome()
  const workspace =
    typeof value.workspace === 'string' && value.workspace.trim() !== ''
      ? resolve(value.workspace)
      : join(dshHome, 'weixin', 'workspace')
  const mediaMaxBytes = value.mediaMaxBytes ?? DEFAULT_MEDIA_MAX_BYTES
  if (!Number.isSafeInteger(mediaMaxBytes) || mediaMaxBytes <= 0) {
    throw new TypeError('config.mediaMaxBytes must be a positive integer')
  }
  const windowMs = value.windowMs ?? DEFAULT_WINDOW_MS
  if (!Number.isSafeInteger(windowMs) || windowMs < 0) {
    throw new TypeError('config.windowMs must be a non-negative integer')
  }
  let mediaRoots
  if (value.mediaRoots !== undefined) {
    if (!Array.isArray(value.mediaRoots) || value.mediaRoots.length === 0) {
      throw new TypeError('config.mediaRoots must be a non-empty array when provided')
    }
    mediaRoots = value.mediaRoots.map((root) => {
      if (typeof root !== 'string' || root.trim() === '') {
        throw new TypeError('config.mediaRoots entries must be non-empty strings')
      }
      return resolve(root)
    })
  } else {
    mediaRoots = [workspace, dshHome, tmpdir()]
  }
  return {
    enabled: value.enabled !== false,
    dshHome,
    workspace,
    mediaMaxBytes,
    mediaRoots,
    windowMs,
    blockSecrets: value.blockSecrets !== false,
    now: typeof value.now === 'function' ? value.now : Date.now,
  }
}

function ensureEnabled(config) {
  if (!config.enabled) {
    throw new WeixinToolError('DISABLED', 'Weixin tools are disabled in the plugin settings')
  }
}

function assertNoSecrets(config, text) {
  if (!config.blockSecrets) return
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.re.test(text)) {
      throw new WeixinToolError(
        'SENSITIVE_CONTENT',
        `message appears to contain a credential (${pattern.code}); remove it before sending`,
      )
    }
  }
}

// -- accounts / recipients ------------------------------------------------

async function readAccounts(runtime) {
  const raw = await runtime.accounts()
  if (!Array.isArray(raw)) {
    throw new TypeError('runtime.accounts() must return an array')
  }
  return raw.map(normalizeAccount)
}

function normalizeAccount(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id === '') {
    throw new TypeError('runtime.accounts() returned an account without an id')
  }
  return {
    id: raw.id,
    owner: typeof raw.owner === 'string' && raw.owner !== '' ? raw.owner : null,
    status: typeof raw.status === 'string' && raw.status !== '' ? raw.status : 'unknown',
    lastInboundAt: finiteOrNull(raw.lastInboundAt),
    default: raw.default === true,
    label: typeof raw.label === 'string' && raw.label !== '' ? raw.label : null,
  }
}

async function resolveAccount(runtime, ref) {
  const accounts = await readAccounts(runtime)
  if (accounts.length === 0) {
    throw new WeixinToolError('NO_ACCOUNT', 'no Weixin account is configured')
  }
  if (ref === undefined || ref === null || ref === '') {
    return accounts.find((account) => account.default) ?? accounts[0]
  }
  if (typeof ref !== 'string') {
    throw new WeixinToolError('INVALID_ARGUMENTS', 'account must be a string')
  }
  const account = accounts.find((candidate) => candidate.id === ref)
  if (!account) {
    throw new WeixinToolError('UNKNOWN_ACCOUNT', 'the requested Weixin account is not configured')
  }
  return account
}

async function resolveRecipient(runtime, account, to) {
  if (to === undefined || to === null || to === '' || to === 'owner') {
    if (account.owner === null) {
      throw new WeixinToolError('NO_OWNER', 'the Weixin account has no bound owner yet')
    }
    return account.owner
  }
  if (typeof to !== 'string') {
    throw new WeixinToolError('INVALID_ARGUMENTS', 'to must be a string')
  }
  const value = to.trim()
  if (value === '' || value === 'owner') {
    if (account.owner === null) {
      throw new WeixinToolError('NO_OWNER', 'the Weixin account has no bound owner yet')
    }
    return account.owner
  }
  const separator = value.indexOf(':')
  let peerUserId = value
  if (separator > 0) {
    if (value.slice(0, separator) !== account.id) {
      throw new WeixinToolError('UNKNOWN_RECIPIENT', 'recipient is not a known chat')
    }
    peerUserId = value.slice(separator + 1)
  }
  if (peerUserId === '') {
    throw new WeixinToolError('UNKNOWN_RECIPIENT', 'recipient is not a known chat')
  }
  const known = new Set()
  if (account.owner !== null) known.add(account.owner)
  for (const chat of normalizeChats(await runtime.chats(account.id))) {
    known.add(chat.peerUserId)
  }
  if (known.has(peerUserId)) return peerUserId
  // list_chats exposes only masked ids; accept one back when it identifies
  // exactly one known chat, so the model can address a chat it just listed
  // without ever seeing the full peer id.
  const masked = [...known].filter((candidate) => maskPeerId(candidate) === peerUserId)
  if (masked.length === 1) return masked[0]
  throw new WeixinToolError('UNKNOWN_RECIPIENT', 'recipient is not a known chat')
}

function normalizeChats(raw) {
  if (!Array.isArray(raw)) return []
  const chats = []
  for (const chat of raw) {
    if (!chat || typeof chat !== 'object') continue
    if (typeof chat.peerUserId !== 'string' || chat.peerUserId === '') continue
    chats.push({
      peerUserId: chat.peerUserId,
      lastActiveAt: finiteOrNull(chat.lastActiveAt) ?? 0,
    })
  }
  return chats
}

async function collectChats(runtime, accounts) {
  const rows = new Map()
  for (const account of accounts) {
    if (account.owner !== null) {
      rows.set(`${account.id}\n${account.owner}`, {
        account: account.id,
        peerUserId: account.owner,
        isOwner: true,
        lastActiveAt: account.lastInboundAt ?? 0,
      })
    }
    for (const chat of normalizeChats(await runtime.chats(account.id))) {
      const key = `${account.id}\n${chat.peerUserId}`
      const existing = rows.get(key)
      if (existing) {
        existing.lastActiveAt = Math.max(existing.lastActiveAt, chat.lastActiveAt)
        continue
      }
      rows.set(key, {
        account: account.id,
        peerUserId: chat.peerUserId,
        isOwner: chat.peerUserId === account.owner,
        lastActiveAt: chat.lastActiveAt,
      })
    }
  }
  return [...rows.values()].sort((left, right) => right.lastActiveAt - left.lastActiveAt)
}

// -- media ----------------------------------------------------------------

async function resolveMedia(input, config, signal) {
  const hasPath = input.path !== undefined && input.path !== null && input.path !== ''
  const hasUrl = input.url !== undefined && input.url !== null && input.url !== ''
  if (hasPath === hasUrl) {
    throw new WeixinToolError(
      'INVALID_MEDIA_SOURCE',
      'provide exactly one of path or url',
    )
  }
  const kind = normalizeKind(input.kind)
  if (hasPath) {
    if (typeof input.path !== 'string') {
      throw new WeixinToolError('INVALID_ARGUMENTS', 'path must be a string')
    }
    const local = await resolveLocalMedia(input.path, config, signal)
    return { path: local.path, kind: kind ?? local.kind, size: local.size }
  }
  if (typeof input.url !== 'string') {
    throw new WeixinToolError('INVALID_ARGUMENTS', 'url must be a string')
  }
  const url = assertSafeUrl(input.url)
  return { url, kind: kind ?? inferKind(new URL(url).pathname) }
}

function normalizeKind(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !MEDIA_KINDS.includes(value)) {
    throw new WeixinToolError(
      'INVALID_ARGUMENTS',
      `kind must be one of ${MEDIA_KINDS.join(', ')}`,
    )
  }
  return value
}

async function resolveLocalMedia(rawPath, config, signal) {
  const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(config.workspace, rawPath)
  let target
  try {
    target = await realpath(absolute)
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new WeixinToolError('MEDIA_NOT_FOUND', 'media path does not exist', { cause: err })
    }
    throw new WeixinToolError('MEDIA_NOT_FOUND', 'media path cannot be resolved', { cause: err })
  }
  const roots = await realAllowedRoots(config)
  if (!roots.some((root) => isInside(root, target))) {
    throw new WeixinToolError('PATH_NOT_ALLOWED', 'media path is outside the allowed directories')
  }
  const info = await stat(target)
  if (!info.isFile()) {
    throw new WeixinToolError('MEDIA_NOT_A_FILE', 'media path is not a regular file')
  }
  if (info.size > config.mediaMaxBytes) {
    throw new WeixinToolError('MEDIA_TOO_LARGE', 'media file exceeds the configured size limit')
  }
  throwIfAborted(signal)
  return { path: target, kind: inferKind(target), size: info.size }
}

async function realAllowedRoots(config) {
  const roots = []
  for (const candidate of config.mediaRoots) {
    try {
      const target = await realpath(candidate)
      const info = await stat(target)
      if (info.isDirectory() && !roots.includes(target)) roots.push(target)
    } catch {
      // A root that does not exist cannot contain an existing file.
    }
  }
  return roots
}

function isInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function inferKind(name) {
  const extension = extname(String(name)).toLowerCase()
  if (IMAGE_EXTENSIONS.has(extension)) return 'image'
  if (VIDEO_EXTENSIONS.has(extension)) return 'video'
  if (VOICE_EXTENSIONS.has(extension)) return 'voice'
  return 'file'
}

function assertSafeUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch (err) {
    throw new WeixinToolError('INVALID_URL', 'media URL is not a valid absolute URL', { cause: err })
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WeixinToolError('INVALID_URL', 'media URL must use http or https')
  }
  if (url.username !== '' || url.password !== '') {
    throw new WeixinToolError('INVALID_URL', 'media URL must not contain credentials')
  }
  if (url.hostname === '' || isPrivateHost(url.hostname)) {
    throw new WeixinToolError('INVALID_URL', 'media URL must not target a local or private address')
  }
  return url.toString()
}

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const family = isIP(host)
  if (family === 4) {
    const [a, b] = host.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19))
    )
  }
  if (family === 6) {
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
    if (mapped) return isPrivateHost(mapped[1])
    if (host === '::' || host === '::1') return true
    if (host.startsWith('fc') || host.startsWith('fd')) return true
    if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) {
      return true
    }
  }
  return false
}

// -- result normalization & rendering ------------------------------------

function normalizeSendResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('runtime send returned no result object')
  }
  const messageIds = Array.isArray(raw.messageIds)
    ? raw.messageIds.filter((id) => typeof id === 'string' && id !== '')
    : typeof raw.messageId === 'string' && raw.messageId !== ''
      ? [raw.messageId]
      : []
  const ok = raw.ok !== false
  const result = {
    ok,
    messageId: messageIds[0] ?? null,
    messageIds,
    segments: nonNegativeInteger(raw.segments, messageIds.length),
    delivered: nonNegativeInteger(raw.delivered, ok ? messageIds.length : 0),
    queued: nonNegativeInteger(raw.queued, 0),
  }
  if (raw.error) result.error = normalizeError(raw.error)
  else if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    result.error = normalizeError(raw.errors[0])
  }
  return result
}

function normalizeError(raw) {
  if (typeof raw === 'string' && raw !== '') {
    return { code: 'SEND_FAILED', message: raw.slice(0, 300) }
  }
  const code =
    typeof raw?.code === 'string' || typeof raw?.code === 'number'
      ? String(raw.code)
      : 'SEND_FAILED'
  const message =
    typeof raw?.message === 'string' && raw.message !== ''
      ? raw.message.slice(0, 300)
      : 'send failed'
  return { code, message }
}

function nonNegativeInteger(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function renderSendResult(value) {
  const ids = value.messageIds.length > 0 ? ` messageIds: ${value.messageIds.join(', ')}` : ''
  if (value.ok) {
    return `Sent ${value.delivered} segment(s) to Weixin.${ids}`
  }
  const reason = value.error ? `${value.error.code}: ${value.error.message}` : 'send failed'
  return value.queued
    ? `Queued for later delivery (${value.segments} segment(s)): ${reason}`
    : `Failed to send: ${reason}`
}

function renderChats(value) {
  if (value.chats.length === 0) return 'No known Weixin chats.'
  return value.chats
    .map((chat) => {
      const active = chat.lastActiveAt > 0 ? new Date(chat.lastActiveAt).toISOString() : 'unknown'
      return `- ${chat.peer} (${chat.account}${chat.isOwner ? ', owner' : ''}) last active ${active}`
    })
    .join('\n')
}

function renderStatus(value) {
  const head = `Weixin tools: ${value.enabled ? 'enabled' : 'disabled'}`
  if (value.accounts.length === 0) return `${head}\nNo Weixin account is configured.`
  const lines = value.accounts.map((account) => {
    const label = account.label ? ` (${account.label})` : ''
    const window =
      account.windowRemainingMs === null
        ? 'unknown'
        : `${Math.max(0, Math.floor(account.windowRemainingMs / 60_000))}m`
    return `- ${account.id}${label}: ${account.status}; window ${window}; queue ${account.queueLength}; owner ${account.owner ?? 'unknown'}`
  })
  return [head, ...lines].join('\n')
}
