/**
 * iLink bot API client (issue #67, 002 §3/§5).
 *
 * `createIlinkApi` is the protocol seam consumed by the outbound sender (#71),
 * the account poller (#68), outbound media (#72) and typing. Every method takes
 * an `account` descriptor so one client can serve multiple accounts:
 *
 *   { id, baseUrl, token, channelVersion, botAgent, ilinkUserId,
 *     getContextToken(peer), setContextToken(peer, token), contextTokens }
 *
 * Responses are returned in wire shape (snake_case) and non-zero
 * `ret`/`errcode` is thrown as `IlinkError` (see errors.mjs).
 */

import {
  DEFAULT_API_TIMEOUT_MS,
  DEFAULT_CHANNEL_VERSION,
  DEFAULT_CONFIG_TIMEOUT_MS,
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  DEFAULT_TYPING_TIMEOUT_MS,
  TypingStatus,
} from './constants.mjs'
import {
  IlinkError,
  IlinkErrorCode,
  assertIlinkResponse,
  isStaleTokenError,
} from './errors.mjs'
import { buildBaseInfo } from './headers.mjs'
import { requestJson } from './http.mjs'

const DEFAULT_TICKET_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_TICKET_RETRY_MS = 60 * 1000

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function accountObject(account) {
  if (typeof account === 'string' && account !== '') return { id: account }
  if (account && typeof account === 'object') return account
  return {}
}

function resolveAccount(account, defaults) {
  const raw = accountObject(account)
  return {
    raw,
    id: firstString(raw.id, raw.accountId, defaults.id) ?? 'default',
    baseUrl:
      firstString(raw.baseUrl, raw.base_url, defaults.baseUrl) ?? DEFAULT_ILINK_BASE_URL,
    token: firstString(raw.token, raw.botToken, raw.bot_token, defaults.token) ?? '',
    channelVersion:
      firstString(raw.channelVersion, raw.channel_version, defaults.channelVersion) ??
      DEFAULT_CHANNEL_VERSION,
    botAgent:
      raw.botAgent ?? raw.bot_agent ?? defaults.botAgent ?? undefined,
    ilinkUserId: firstString(
      raw.ilinkUserId,
      raw.ilink_user_id,
      raw.owner,
      raw.userId,
    ),
  }
}

function baseInfoFor(context) {
  return buildBaseInfo({
    channelVersion: context.channelVersion,
    botAgent: context.botAgent,
  })
}

function requestOptions(context, defaults, overrides) {
  return {
    fetch: defaults.fetch,
    logger: defaults.logger,
    appId: defaults.appId,
    clientVersion: context.channelVersion,
    randomUint32: defaults.randomUint32,
    baseUrl: context.baseUrl,
    token: context.token,
    ...overrides,
  }
}

async function resolveContextToken(rawAccount, accountId, peer) {
  if (typeof rawAccount.getContextToken === 'function') {
    for (const key of [`${accountId}:${peer}`, peer]) {
      try {
        const value = await rawAccount.getContextToken(key)
        if (typeof value === 'string' && value !== '') return value
      } catch {
        /* fall through to the maps */
      }
    }
  }
  const tokens = rawAccount.contextTokens ?? rawAccount.context_tokens
  for (const key of [`${accountId}:${peer}`, peer]) {
    if (tokens instanceof Map) {
      const value = tokens.get(key)
      if (typeof value === 'string' && value !== '') return value
    } else if (tokens && typeof tokens === 'object') {
      const value = tokens[key]
      if (typeof value === 'string' && value !== '') return value
    }
  }
  return undefined
}

/**
 * Create an iLink API client.
 *
 * @param {object} [options]
 * @param {Function} [options.fetch]
 * @param {Function} [options.logger] - (level, message, meta?) => void; receives no secrets
 * @param {string} [options.baseUrl]
 * @param {string} [options.token]
 * @param {string} [options.channelVersion]
 * @param {string|null} [options.botAgent]
 * @param {string} [options.appId]
 * @param {Function} [options.randomUint32]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.longPollTimeoutMs]
 * @param {number} [options.configTimeoutMs]
 * @param {number} [options.typingTimeoutMs]
 * @param {number} [options.ticketTtlMs]
 * @param {number} [options.ticketRetryMs]
 */
export function createIlinkApi(options = {}) {
  const defaults = {
    fetch: options.fetch,
    logger: options.logger,
    appId: options.appId,
    baseUrl: options.baseUrl,
    token: options.token,
    channelVersion: options.channelVersion,
    botAgent: options.botAgent,
    id: options.accountId ?? options.id,
    randomUint32: options.randomUint32,
  }
  const timeouts = {
    api: options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    longPoll: options.longPollTimeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS,
    config: options.configTimeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
    typing: options.typingTimeoutMs ?? DEFAULT_TYPING_TIMEOUT_MS,
  }
  const ticketTtlMs = Number.isFinite(options.ticketTtlMs)
    ? options.ticketTtlMs
    : DEFAULT_TICKET_TTL_MS
  const ticketRetryMs = Number.isFinite(options.ticketRetryMs)
    ? options.ticketRetryMs
    : DEFAULT_TICKET_RETRY_MS
  const tickets = new Map()

  async function getTypingTicket(context, toUserId, contextToken) {
    const key = `${context.id}:${toUserId}`
    const now = Date.now()
    const cached = tickets.get(key)
    if (cached && now < cached.nextFetchAt) {
      if (cached.ticket) return cached.ticket
      throw new IlinkError(
        IlinkErrorCode.TYPING_UNAVAILABLE,
        'typing ticket unavailable (retry deferred)',
      )
    }

    try {
      const response = await getConfig({
        account: {
          ...context.raw,
          id: context.id,
          baseUrl: context.baseUrl,
          token: context.token,
          channelVersion: context.channelVersion,
          botAgent: context.botAgent,
        },
        ilinkUserId: toUserId,
        contextToken,
        timeoutMs: timeouts.typing,
      })
      const ticket = typeof response.typing_ticket === 'string' ? response.typing_ticket : ''
      if (ticket === '') {
        tickets.set(key, { ticket: '', nextFetchAt: now + ticketRetryMs })
        throw new IlinkError(
          IlinkErrorCode.TYPING_UNAVAILABLE,
          'getconfig returned no typing_ticket',
        )
      }
      tickets.set(key, { ticket, nextFetchAt: now + ticketTtlMs })
      return ticket
    } catch (error) {
      if (isStaleTokenError(error)) throw error
      tickets.set(key, { ticket: '', nextFetchAt: now + ticketRetryMs })
      throw new IlinkError(IlinkErrorCode.TYPING_UNAVAILABLE, 'typing ticket fetch failed', {
        cause: error,
      })
    }
  }

  async function getUpdates({ account, cursor, timeoutMs, signal } = {}) {
    const context = resolveAccount(account, defaults)
    const previousCursor = typeof cursor === 'string' ? cursor : ''
    try {
      const response = await requestJson(
        requestOptions(context, defaults, {
          endpoint: 'ilink/bot/getupdates',
          method: 'POST',
          body: {
            get_updates_buf: previousCursor,
            base_info: baseInfoFor(context),
          },
          timeoutMs: timeoutMs ?? timeouts.longPoll,
          signal,
          label: 'getUpdates',
        }),
      )
      return assertIlinkResponse(response, 'getUpdates')
    } catch (error) {
      // A client-side long-poll timeout is normal: return an empty batch so the
      // poller simply issues the next request (002 §3).
      if (error instanceof IlinkError && error.code === IlinkErrorCode.TIMEOUT && !signal?.aborted) {
        return { ret: 0, msgs: [], get_updates_buf: previousCursor }
      }
      throw error
    }
  }

  async function sendMessage({ account, body, timeoutMs, signal } = {}) {
    const context = resolveAccount(account, defaults)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new IlinkError(
        IlinkErrorCode.INVALID_REQUEST,
        'sendMessage requires the iLink request body',
      )
    }
    const payload =
      body.base_info && typeof body.base_info === 'object'
        ? body
        : { ...body, base_info: baseInfoFor(context) }
    const response = await requestJson(
      requestOptions(context, defaults, {
        endpoint: 'ilink/bot/sendmessage',
        method: 'POST',
        body: payload,
        timeoutMs: timeoutMs ?? timeouts.api,
        signal,
        label: 'sendMessage',
        // Progress items (type 11/12) may be acknowledged with an empty 200
        // body; text sends return JSON. Accept both.
        allowEmpty: true,
      }),
    )
    return assertIlinkResponse(response, 'sendMessage')
  }

  async function getUploadUrl({ account, ...input } = {}) {
    const context = resolveAccount(account, defaults)
    const params =
      input.params && typeof input.params === 'object' && !Array.isArray(input.params)
        ? input.params
        : input
    const body = {
      filekey: params.filekey,
      media_type: params.media_type ?? params.mediaType,
      to_user_id: params.to_user_id ?? params.toUserId,
      rawsize: params.rawsize,
      rawfilemd5: params.rawfilemd5,
      filesize: params.filesize,
      ...(params.thumb_rawsize === undefined ? {} : { thumb_rawsize: params.thumb_rawsize }),
      ...(params.thumb_rawfilemd5 === undefined
        ? {}
        : { thumb_rawfilemd5: params.thumb_rawfilemd5 }),
      ...(params.thumb_filesize === undefined
        ? {}
        : { thumb_filesize: params.thumb_filesize }),
      ...(params.no_need_thumb === undefined ? {} : { no_need_thumb: params.no_need_thumb }),
      ...(params.aeskey === undefined ? {} : { aeskey: params.aeskey }),
      base_info: baseInfoFor(context),
    }
    const response = await requestJson(
      requestOptions(context, defaults, {
        endpoint: 'ilink/bot/getuploadurl',
        method: 'POST',
        body,
        timeoutMs: params.timeoutMs ?? timeouts.api,
        signal: params.signal,
        label: 'getUploadUrl',
      }),
    )
    return assertIlinkResponse(response, 'getUploadUrl')
  }

  async function getConfig({
    account,
    ilinkUserId,
    contextToken,
    timeoutMs,
    signal,
  } = {}) {
    const context = resolveAccount(account, defaults)
    if (typeof ilinkUserId !== 'string' || ilinkUserId === '') {
      throw new IlinkError(
        IlinkErrorCode.INVALID_REQUEST,
        'getConfig requires ilinkUserId',
      )
    }
    const response = await requestJson(
      requestOptions(context, defaults, {
        endpoint: 'ilink/bot/getconfig',
        method: 'POST',
        body: {
          ilink_user_id: ilinkUserId,
          ...(typeof contextToken === 'string' && contextToken !== ''
            ? { context_token: contextToken }
            : {}),
          base_info: baseInfoFor(context),
        },
        timeoutMs: timeoutMs ?? timeouts.config,
        signal,
        label: 'getConfig',
      }),
    )
    return assertIlinkResponse(response, 'getConfig')
  }

  async function sendTyping({ account, toUserId, status, contextToken, signal } = {}) {
    const context = resolveAccount(account, defaults)
    if (typeof toUserId !== 'string' || toUserId === '') {
      throw new IlinkError(
        IlinkErrorCode.INVALID_REQUEST,
        'sendTyping requires toUserId',
      )
    }
    if (status !== TypingStatus.TYPING && status !== TypingStatus.CANCEL) {
      throw new IlinkError(
        IlinkErrorCode.INVALID_REQUEST,
        'sendTyping status must be 1 (typing) or 2 (cancel)',
      )
    }
    const resolvedContextToken =
      contextToken ?? (await resolveContextToken(context.raw, context.id, toUserId))
    const ticket = await getTypingTicket(context, toUserId, resolvedContextToken)
    const response = await requestJson(
      requestOptions(context, defaults, {
        endpoint: 'ilink/bot/sendtyping',
        method: 'POST',
        body: {
          ilink_user_id: toUserId,
          typing_ticket: ticket,
          status,
          base_info: baseInfoFor(context),
        },
        timeoutMs: timeouts.typing,
        signal,
        allowEmpty: true,
        label: 'sendTyping',
      }),
    )
    return assertIlinkResponse(response, 'sendTyping')
  }

  async function notifyStart({ account, timeoutMs, signal } = {}) {
    const context = resolveAccount(account, defaults)
    const response = await requestJson(
      requestOptions(context, defaults, {
        endpoint: 'ilink/bot/msg/notifystart',
        method: 'POST',
        body: { base_info: baseInfoFor(context) },
        timeoutMs: timeoutMs ?? timeouts.config,
        signal,
        allowEmpty: true,
        label: 'notifyStart',
      }),
    )
    return assertIlinkResponse(response, 'notifyStart')
  }

  async function notifyStop({ account, timeoutMs, signal } = {}) {
    const context = resolveAccount(account, defaults)
    const response = await requestJson(
      requestOptions(context, defaults, {
        endpoint: 'ilink/bot/msg/notifystop',
        method: 'POST',
        body: { base_info: baseInfoFor(context) },
        timeoutMs: timeoutMs ?? timeouts.config,
        signal,
        allowEmpty: true,
        label: 'notifyStop',
      }),
    )
    return assertIlinkResponse(response, 'notifyStop')
  }

  /** Drop cached typing tickets (tests / account removal). */
  function clearTypingCache(account) {
    if (account === undefined) {
      tickets.clear()
      return
    }
    const context = resolveAccount(account, defaults)
    for (const key of tickets.keys()) {
      if (key.startsWith(`${context.id}:`)) tickets.delete(key)
    }
  }

  return {
    getUpdates,
    sendMessage,
    getUploadUrl,
    getConfig,
    sendTyping,
    notifyStart,
    notifyStop,
    clearTypingCache,
  }
}
