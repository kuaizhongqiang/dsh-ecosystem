/**
 * Slash commands for Weixin (issue #73, docs/009-commands.md).
 *
 * Boundary: this module never sends a Weixin message and never mutates a
 * Session. `CommandRouter.handle()` turns one inbound text into a decision:
 *
 *   { kind: 'message' }                       not a command — deliver it
 *   { kind: 'dropped', reason: 'not-owner' }  non-owner command — audit only
 *   { kind: 'reply', text }                   host sends via sender.sendText()
 *   { kind: 'action', action, ... }           host applies via bridge/approval/notify
 *
 * Commands are owner-only. An unknown `/x` is answered with the help text
 * rather than forwarded to the model (issue #73 + 001-design §6 heading);
 * non-owner commands are dropped without a hint to avoid probing.
 */

/**
 * The command table. `action` is the effect the plugin index has to apply;
 * commands without one are answered directly with text.
 */
export const COMMANDS = Object.freeze([
  Object.freeze({
    name: 'new',
    usage: '/new',
    summary: '结束当前会话映射，下一条消息新建（旧会话保留）',
  }),
  Object.freeze({ name: 'stop', usage: '/stop', summary: '停止当前回合', action: 'session/stop' }),
  Object.freeze({ name: 'status', usage: '/status', summary: '查看账号、会话、模型、上下文与窗口' }),
  Object.freeze({
    name: 'model',
    usage: '/model <id>',
    summary: '切换当前会话模型（下一回合生效）',
    action: 'session/model',
  }),
  Object.freeze({
    name: 'preset',
    usage: '/preset [<id>|reset]',
    summary: '切换本 peer 的预设（下一次新建会话生效；无参看当前与可选）',
    action: 'session/preset',
  }),
  Object.freeze({
    name: 'notify',
    usage: '/notify on|off',
    summary: '本 peer 的回合结束通知开关',
    action: 'notify/set',
  }),
  Object.freeze({
    name: 'approve',
    usage: '/approve <code>',
    summary: '批准一次危险操作',
    action: 'approval/answer',
  }),
  Object.freeze({
    name: 'deny',
    usage: '/deny <code>',
    summary: '拒绝一次危险操作',
    action: 'approval/answer',
  }),
  Object.freeze({ name: 'help', usage: '/help', summary: '显示本帮助' }),
])

const COMMANDS_BY_NAME = new Map(COMMANDS.map((command) => [command.name, command]))
const COMMAND_NAMES = Object.freeze(COMMANDS.map((command) => command.name))

/** Hint appended when a context usage check crosses 80% (001 §4.3). */
export const NEW_SESSION_SUGGESTION = '上下文已接近上限，可发送 /new 开新会话。'

/** Account part of the canonical peer key (`accountId:peerUserId`). */
export function accountIdOf(peer) {
  if (typeof peer !== 'string' || peer === '') return ''
  const index = peer.indexOf(':')
  return index < 0 ? peer : peer.slice(0, index)
}

/**
 * Parse one inbound text into a command decision.
 *
 * Grammar: trim the whole message; it is a command only when it starts with
 * `/` and the first token is in the table. A bare `/` and unknown tokens are
 * reported as `unknown` so the router can answer with help instead of waking
 * the model.
 *
 * @param {string} text
 * @returns {{ kind: 'message' }
 *   | { kind: 'command', name: string, usage: string, args: string, argv: string[] }
 *   | { kind: 'unknown', name: string }}
 */
export function parseCommand(text) {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (!trimmed.startsWith('/')) return { kind: 'message' }
  const match = /^([^\s/]+)(?:\s+([\s\S]*))?$/.exec(trimmed.slice(1))
  if (!match) return { kind: 'unknown', name: '' }
  const name = match[1].toLowerCase()
  const command = COMMANDS_BY_NAME.get(name)
  if (!command) return { kind: 'unknown', name }
  const args = (match[2] ?? '').trim()
  return {
    kind: 'command',
    name,
    usage: command.usage,
    args,
    argv: args === '' ? [] : args.split(/\s+/),
  }
}

/** The static help text; kept under 1,500 characters (issue #73 DoD). */
export function helpText() {
  const lines = ['微信命令（仅 owner 可用）：']
  for (const command of COMMANDS) lines.push(`${command.usage} — ${command.summary}`)
  lines.push('未知命令只回本帮助，不会发给模型。')
  return lines.join('\n')
}

/** Help response for an unknown `/x`; never forwarded to the model. */
export function unknownCommandText(name) {
  const label = typeof name === 'string' ? name.slice(0, 32) : ''
  return `未知命令：/${label}\n\n${helpText()}`
}

/** One-line notice after a manual or automatic session rotation. */
export function formatNewSessionNotice(result = {}) {
  const oldSessionId =
    typeof result.oldSessionId === 'string' && result.oldSessionId !== ''
      ? result.oldSessionId
      : '未知'
  return `已开新会话（旧会话 ID ${oldSessionId}）`
}

/** Reply after `/stop`; `stopped` is the bridge's return value. */
export function formatStopReply(stopped) {
  return stopped === true ? '已停止当前回合。' : '当前没有运行中的回合。'
}

export function formatModelReply(model) {
  return `模型已切换为 ${String(model)}（下一回合生效）。`
}

export function formatPresetReply(presetId) {
  return `预设已设为 ${String(presetId)}（只影响本微信会话）：下一次新建会话生效；如需立即切换请发送 /new。`
}

export function formatPresetResetReply(defaultPresetId) {
  return `已恢复为全局默认预设 ${String(defaultPresetId)}：下一次新建会话生效。`
}

/**
 * Render `/preset` without arguments: the peer's effective preset plus the roster.
 * @param {{ session?: string, current?: string, override?: string, configured?: string,
 *   presets?: Array<{ id: string, name?: string, broken?: string }> }} facts
 */
export function formatPresetInfo(facts = {}) {
  const pick = (value) => (typeof value === 'string' && value !== '' ? value : null)
  // `session`: the preset the running session records; `override`: the peer's own
  // choice for the next session (`/preset <id>`). `current` stays accepted for
  // older callers.
  const session = pick(facts.session) ?? pick(facts.current)
  const override = pick(facts.override)
  const configured = typeof facts.configured === 'string' && facts.configured !== '' ? facts.configured : null
  const lines = ['📱 预设']
  lines.push(`本会话：${session ?? '未记录（下一条消息按默认创建）'}`)
  lines.push(`本 peer 覆盖：${override ?? '未单独设置（跟随全局）'}`)
  lines.push(`全局默认：${configured ?? '未知'}`)
  const presets = Array.isArray(facts.presets) ? facts.presets : []
  if (presets.length > 0) {
    const items = presets.map((preset) => {
      const name = typeof preset.name === 'string' && preset.name !== '' ? ` ${preset.name}` : ''
      const broken = typeof preset.broken === 'string' ? '（当前不可用）' : ''
      return `${preset.id}${name}${broken}`
    })
    lines.push(`可选：${items.join('、')}`)
  }
  lines.push('用法：/preset <id> 设置本 peer；/preset reset 恢复全局；/new 让设置生效')
  return lines.join('\n')
}

export function formatNotifyReply(enabled) {
  return `回合结束通知已${enabled === true ? '开启' : '关闭'}。`
}

function formatPercent(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '未知'
  const percent = number <= 1 ? number * 100 : number
  return `${Math.round(percent)}%`
}

function formatDuration(ms) {
  const number = Number(ms)
  if (!Number.isFinite(number) || number < 0) return '未知'
  if (number < 60_000) return `${Math.max(0, Math.round(number / 1000))} 秒`
  if (number < 60 * 60_000) return `${Math.round(number / 60_000)} 分钟`
  const hours = Math.floor(number / (60 * 60_000))
  const minutes = Math.round((number % (60 * 60_000)) / 60_000)
  return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`
}

/**
 * `/status` reply. Accepts the persisted mapping plus optional live facts from
 * the host (account state, context usage, current turn, 24h window).
 *
 * @param {object} facts
 * @param {string} [facts.peer]
 * @param {string} [facts.accountId]
 * @param {string} [facts.sessionId]
 * @param {number} [facts.generation]
 * @param {number} [facts.turns]
 * @param {string} [facts.presetId] - the peer's choice for the next session.
 * @param {string} [facts.sessionPreset] - the preset the running session records.
 * @param {string} [facts.model]
 * @param {string} [facts.accountStatus]
 * @param {number} [facts.contextUsage] - ratio (0..1) or percent.
 * @param {number} [facts.turnElapsedMs]
 * @param {number} [facts.windowRemainingMs]
 * @returns {string}
 */
export function formatStatus(facts = {}) {
  const lines = ['📱 微信会话状态']
  const accountId = accountIdOf(facts.peer) || facts.accountId || '未知'
  const accountStatus =
    typeof facts.accountStatus === 'string' && facts.accountStatus !== ''
      ? `（${facts.accountStatus}）`
      : ''
  lines.push(`账号：${accountId}${accountStatus}`)
  if (typeof facts.sessionId === 'string' && facts.sessionId !== '') {
    const generation =
      Number.isSafeInteger(facts.generation) && facts.generation >= 0
        ? `（第 ${facts.generation + 1} 个）`
        : ''
    lines.push(`会话：${facts.sessionId}${generation}`)
  } else {
    lines.push('会话：尚未建立（下一条消息新建）')
  }
  lines.push(`轮次：${Number.isSafeInteger(facts.turns) ? facts.turns : 0}`)
  const presetLabel =
    typeof facts.sessionPreset === 'string' && facts.sessionPreset !== ''
      ? facts.sessionPreset
      : facts.presetId
  lines.push(
    `预设：${typeof presetLabel === 'string' && presetLabel !== '' ? presetLabel : '默认'}` +
      `　模型：${typeof facts.model === 'string' && facts.model !== '' ? facts.model : '跟随预设'}`,
  )
  lines.push(`上下文：${formatPercent(facts.contextUsage)}`)
  if (facts.turnElapsedMs !== undefined) {
    lines.push(`本回合：${formatDuration(facts.turnElapsedMs)}`)
  }
  if (facts.windowRemainingMs !== undefined) {
    lines.push(`窗口剩余：${formatDuration(facts.windowRemainingMs)}`)
  }
  return lines.join('\n')
}

function usageReply(usage) {
  return `用法：${usage}`
}

/**
 * Owner-only slash-command router.
 *
 * It reads the session mapping for `/status` but mutates nothing: actions are
 * returned for the plugin index to apply (docs/009-commands.md §3).
 */
export class CommandRouter {
  #isOwner
  #sessions
  #status
  #audit
  #log

  /**
   * @param {object} options
   * @param {(peer: string, fromUserId: string) => boolean | Promise<boolean>} options.isOwner
   * @param {{ state?: (peer: string) => Promise<object | null> }} [options.sessions]
   * @param {(peer: string, state: object | null) => object | Promise<object>} [options.status]
   * @param {(entry: object) => void} [options.audit]
   * @param {(level: string, message: string) => void} [options.log]
   */
  constructor(options = {}) {
    if (typeof options.isOwner !== 'function') {
      throw new TypeError('CommandRouter requires isOwner(peer, fromUserId)')
    }
    this.#isOwner = options.isOwner
    this.#sessions = options.sessions ?? null
    this.#status = typeof options.status === 'function' ? options.status : null
    this.#audit = typeof options.audit === 'function' ? options.audit : null
    this.#log = typeof options.log === 'function' ? options.log : () => {}
  }

  /**
   * @param {object} input
   * @param {string} input.peer - canonical `accountId:peerUserId`.
   * @param {string} input.fromUserId - sender id from the inbound message.
   * @param {string} input.text
   * @returns {Promise<object>} decision, see the module header.
   */
  async handle(input) {
    if (!input || typeof input !== 'object') {
      throw new TypeError('CommandRouter.handle() requires an input object')
    }
    const peer = typeof input.peer === 'string' ? input.peer : ''
    const fromUserId = typeof input.fromUserId === 'string' ? input.fromUserId : ''
    if (peer === '') throw new TypeError('CommandRouter.handle() requires a peer')
    if (fromUserId === '') throw new TypeError('CommandRouter.handle() requires fromUserId')

    const parsed = parseCommand(input.text)
    if (parsed.kind === 'message') return { kind: 'message' }

    let owner = false
    try {
      owner = (await this.#isOwner(peer, fromUserId)) === true
    } catch (err) {
      this.#log('warn', `weixin owner check failed: ${err?.message ?? 'error'}`)
    }
    if (!owner) {
      const command = parsed.kind === 'command' ? parsed.name : parsed.name || null
      this.#recordAudit({
        type: 'command-dropped',
        reason: 'not-owner',
        peer,
        fromUserId,
        command,
      })
      this.#log('info', `weixin command dropped from non-owner on ${peer}: ${command ?? '(empty)'}`)
      return { kind: 'dropped', reason: 'not-owner', command }
    }

    if (parsed.kind === 'unknown') {
      return { kind: 'reply', command: 'unknown', text: unknownCommandText(parsed.name) }
    }

    switch (parsed.name) {
      case 'help':
        return { kind: 'reply', command: 'help', text: helpText() }
      case 'status':
        return { kind: 'reply', command: 'status', text: await this.#statusText(peer) }
      case 'new':
        return { kind: 'action', command: 'new', action: 'session/new', peer }
      case 'stop':
        return { kind: 'action', command: 'stop', action: 'session/stop', peer }
      case 'model': {
        const model = parsed.argv[0]
        if (!model) return { kind: 'reply', command: 'model', text: usageReply(parsed.usage) }
        return { kind: 'action', command: 'model', action: 'session/model', peer, model }
      }
      case 'preset': {
        const arg = parsed.argv[0]
        if (!arg) return { kind: 'action', command: 'preset', action: 'session/preset', peer, mode: 'info' }
        if (arg.toLowerCase() === 'reset') {
          return { kind: 'action', command: 'preset', action: 'session/preset', peer, mode: 'reset' }
        }
        return { kind: 'action', command: 'preset', action: 'session/preset', peer, mode: 'set', presetId: arg }
      }
      case 'notify': {
        const value = (parsed.argv[0] ?? '').toLowerCase()
        if (value !== 'on' && value !== 'off') {
          return { kind: 'reply', command: 'notify', text: usageReply(parsed.usage) }
        }
        return { kind: 'action', command: 'notify', action: 'notify/set', peer, enabled: value === 'on' }
      }
      case 'approve':
      case 'deny': {
        const code = parsed.argv[0]
        if (!code) return { kind: 'reply', command: parsed.name, text: usageReply(parsed.usage) }
        return {
          kind: 'action',
          command: parsed.name,
          action: 'approval/answer',
          peer,
          decision: parsed.name,
          code,
        }
      }
      default:
        // Unreachable while COMMANDS and this switch stay in sync.
        return { kind: 'reply', command: 'unknown', text: unknownCommandText(parsed.name) }
    }
  }

  async #statusText(peer) {
    let state = null
    if (this.#sessions && typeof this.#sessions.state === 'function') {
      try {
        state = await this.#sessions.state(peer)
      } catch (err) {
        this.#log('warn', `weixin status state read failed: ${err?.message ?? 'error'}`)
      }
    }
    let extra = null
    if (this.#status) {
      try {
        extra = await this.#status(peer, state)
      } catch (err) {
        this.#log('warn', `weixin status facts failed: ${err?.message ?? 'error'}`)
      }
    }
    return formatStatus({ ...(state ?? {}), ...(extra ?? {}), peer })
  }

  #recordAudit(entry) {
    if (!this.#audit) return
    try {
      this.#audit(entry)
    } catch (err) {
      this.#log('warn', `weixin command audit failed: ${err?.message ?? 'error'}`)
    }
  }
}

/** Exposed for table-driven tests and for the host's command listing. */
export { COMMAND_NAMES }
