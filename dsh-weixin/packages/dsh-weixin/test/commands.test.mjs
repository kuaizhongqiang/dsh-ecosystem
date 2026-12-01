/** Slash-command parsing and routing (issue #73). No network, no harness. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  COMMANDS,
  COMMAND_NAMES,
  CommandRouter,
  accountIdOf,
  formatNewSessionNotice,
  formatNotifyReply,
  formatPresetInfo,
  formatPresetReply,
  formatStatus,
  formatStopReply,
  helpText,
  parseCommand,
  unknownCommandText,
} from '../src/commands.mjs'

const PEER = 'acct-1:owner@im.wechat'
const OWNER = 'owner@im.wechat'

function ownerOnly(overrides = {}) {
  const audits = []
  const router = new CommandRouter({
    isOwner: (peer, fromUserId) => peer === PEER && fromUserId === OWNER,
    audit: (entry) => audits.push(entry),
    ...overrides,
  })
  return { router, audits }
}

function stateFor(overrides = {}) {
  return {
    sessionId: 'wx-abc',
    generation: 0,
    presetId: 'standard',
    model: null,
    turns: 4,
    lastActiveAt: Date.now(),
    ...overrides,
  }
}

test('the command table exposes every issue #73 command', () => {
  assert.deepEqual(COMMAND_NAMES, [
    'new',
    'stop',
    'status',
    'model',
    'preset',
    'notify',
    'approve',
    'deny',
    'help',
  ])
  assert.equal(COMMANDS.length, 9)
})

test('parseCommand accepts the full table with arguments', () => {
  const cases = [
    ['/new', 'new', []],
    ['/stop', 'stop', []],
    ['/status', 'status', []],
    ['/model deepseek-chat', 'model', ['deepseek-chat']],
    ['/preset minimal', 'preset', ['minimal']],
    ['/notify on', 'notify', ['on']],
    ['/notify off', 'notify', ['off']],
    ['/approve 123456', 'approve', ['123456']],
    ['/deny 123456', 'deny', ['123456']],
    ['/help', 'help', []],
  ]
  for (const [text, name, argv] of cases) {
    const parsed = parseCommand(text)
    assert.equal(parsed.kind, 'command', text)
    assert.equal(parsed.name, name, text)
    assert.deepEqual(parsed.argv, argv, text)
  }
})

test('parseCommand trims and splits but keeps ids intact', () => {
  const parsed = parseCommand('  /model   deepseek-chat  ')
  assert.equal(parsed.kind, 'command')
  assert.equal(parsed.args, 'deepseek-chat')
  assert.deepEqual(parsed.argv, ['deepseek-chat'])

  const extra = parseCommand('/preset minimal now')
  assert.equal(extra.name, 'preset')
  assert.deepEqual(extra.argv, ['minimal', 'now'])

  // Case-insensitive command names are friendlier on a phone keyboard.
  assert.equal(parseCommand('/HELP').name, 'help')
})

test('non-commands are forwarded, unknown slash commands are not', () => {
  assert.deepEqual(parseCommand('hello'), { kind: 'message' })
  assert.deepEqual(parseCommand(' 你好 /help'), { kind: 'message' })
  assert.deepEqual(parseCommand(''), { kind: 'message' })
  assert.deepEqual(parseCommand('/'), { kind: 'unknown', name: '' })
  assert.deepEqual(parseCommand('/wat'), { kind: 'unknown', name: 'wat' })
  assert.deepEqual(parseCommand('/help me please'), { kind: 'command', name: 'help', usage: '/help', args: 'me please', argv: ['me', 'please'] })
})

test('help text lists every command and stays under 1,500 characters', () => {
  const text = helpText()
  assert.ok(text.length <= 1500, `helpText is ${text.length} characters`)
  for (const command of COMMANDS) assert.ok(text.includes(command.usage), command.usage)
})

test('unknown commands answer with help instead of waking the model', async () => {
  const { router } = ownerOnly()
  const outcome = await router.handle({ peer: PEER, fromUserId: OWNER, text: '/wat' })
  assert.equal(outcome.kind, 'reply')
  assert.equal(outcome.command, 'unknown')
  assert.match(outcome.text, /未知命令：\/wat/)
  assert.ok(outcome.text.includes(helpText()))
  assert.ok(outcome.text.length <= 1500 + 40)
})

test('non-owner commands are dropped without a hint and audited', async () => {
  const { router, audits } = ownerOnly()
  for (const text of ['/new', '/wat', '/help']) {
    const outcome = await router.handle({ peer: PEER, fromUserId: 'stranger', text })
    assert.equal(outcome.kind, 'dropped')
    assert.equal(outcome.reason, 'not-owner')
  }
  assert.equal(audits.length, 3)
  assert.deepEqual(audits[0], {
    type: 'command-dropped',
    reason: 'not-owner',
    peer: PEER,
    fromUserId: 'stranger',
    command: 'new',
  })
  // Nothing from the help text leaks to a non-owner probe.
  assert.ok(audits.every((entry) => entry.type === 'command-dropped'))
})

test('non-owner ordinary messages still reach the delivery path', async () => {
  const { router } = ownerOnly()
  const outcome = await router.handle({ peer: PEER, fromUserId: 'stranger', text: 'hello' })
  assert.deepEqual(outcome, { kind: 'message' })
})

test('an owner-check error fails closed', async () => {
  const { router, audits } = ownerOnly({
    isOwner: () => {
      throw new Error('account store unavailable')
    },
  })
  const outcome = await router.handle({ peer: PEER, fromUserId: OWNER, text: '/new' })
  assert.equal(outcome.kind, 'dropped')
  assert.equal(audits.length, 1)
})

test('commands map to the effects the plugin index must apply', async () => {
  const { router } = ownerOnly()
  const send = (text) => router.handle({ peer: PEER, fromUserId: OWNER, text })

  assert.deepEqual(await send('/new'), {
    kind: 'action',
    command: 'new',
    action: 'session/new',
    peer: PEER,
  })
  assert.deepEqual(await send('/stop'), {
    kind: 'action',
    command: 'stop',
    action: 'session/stop',
    peer: PEER,
  })
  assert.deepEqual(await send('/model deepseek-chat'), {
    kind: 'action',
    command: 'model',
    action: 'session/model',
    peer: PEER,
    model: 'deepseek-chat',
  })
  assert.deepEqual(await send('/preset minimal'), {
    kind: 'action',
    command: 'preset',
    action: 'session/preset',
    peer: PEER,
    mode: 'set',
    presetId: 'minimal',
  })
  assert.deepEqual(await send('/preset'), {
    kind: 'action',
    command: 'preset',
    action: 'session/preset',
    peer: PEER,
    mode: 'info',
  })
  assert.deepEqual(await send('/preset reset'), {
    kind: 'action',
    command: 'preset',
    action: 'session/preset',
    peer: PEER,
    mode: 'reset',
  })
  assert.deepEqual(await send('/notify ON'), {
    kind: 'action',
    command: 'notify',
    action: 'notify/set',
    peer: PEER,
    enabled: true,
  })
  assert.deepEqual(await send('/approve 123456'), {
    kind: 'action',
    command: 'approve',
    action: 'approval/answer',
    peer: PEER,
    decision: 'approve',
    code: '123456',
  })
  assert.deepEqual(await send('/deny 123456'), {
    kind: 'action',
    command: 'deny',
    action: 'approval/answer',
    peer: PEER,
    decision: 'deny',
    code: '123456',
  })
})

test('missing or invalid arguments answer with the usage line', async () => {
  const { router } = ownerOnly()
  for (const [text, usage] of [
    ['/model', '/model <id>'],
    ['/notify maybe', '/notify on|off'],
    ['/approve', '/approve <code>'],
    ['/deny', '/deny <code>'],
  ]) {
    const outcome = await router.handle({ peer: PEER, fromUserId: OWNER, text })
    assert.equal(outcome.kind, 'reply', text)
    assert.match(outcome.text, new RegExp(usage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), text)
  }
})

test('status composes the mapping with optional live facts', async () => {
  const sessions = {
    async state() {
      return stateFor({ sessionId: 'wx-abc', generation: 2, turns: 7, model: 'deepseek-chat' })
    },
  }
  const { router } = ownerOnly({
    sessions,
    status: async (peer, state) => ({
      accountStatus: '已连接',
      contextUsage: 0.42,
      turnElapsedMs: 90_000,
      windowRemainingMs: 12 * 60_000,
      sessionId: state.sessionId,
    }),
  })
  const outcome = await router.handle({ peer: PEER, fromUserId: OWNER, text: '/status' })
  assert.equal(outcome.kind, 'reply')
  assert.match(outcome.text, /账号：acct-1（已连接）/)
  assert.match(outcome.text, /会话：wx-abc（第 3 个）/)
  assert.match(outcome.text, /轮次：7/)
  assert.match(outcome.text, /预设：standard　模型：deepseek-chat/)
  assert.match(outcome.text, /上下文：42%/)
  assert.match(outcome.text, /本回合：2 分钟/)
  assert.match(outcome.text, /窗口剩余：12 分钟/)
})

test('status still answers when nothing has been persisted yet', async () => {
  const { router } = ownerOnly({ sessions: { state: async () => null } })
  const outcome = await router.handle({ peer: PEER, fromUserId: OWNER, text: '/status' })
  assert.equal(outcome.kind, 'reply')
  assert.match(outcome.text, /会话：尚未建立/)
  assert.match(outcome.text, /上下文：未知/)
})

test('reply helpers keep the 001 wording', () => {
  assert.equal(formatNewSessionNotice({ oldSessionId: 'wx-old' }), '已开新会话（旧会话 ID wx-old）')
  assert.equal(formatStopReply(true), '已停止当前回合。')
  assert.equal(formatStopReply(false), '当前没有运行中的回合。')
  assert.match(formatPresetReply('minimal'), /\/new/)
  assert.match(formatNotifyReply(true), /开启/)
  assert.match(formatNotifyReply(false), /关闭/)
  assert.equal(accountIdOf('acct:peer@im.wechat'), 'acct')
  assert.equal(accountIdOf(''), '')
  assert.ok(unknownCommandText('x').includes(helpText()))
  assert.equal(formatStatus({ peer: PEER }).split('\n')[0], '📱 微信会话状态')
})

test('formatPresetInfo separates the session preset from the peer choice', () => {
  const text = formatPresetInfo({
    session: 'standard',
    override: 'minimal',
    configured: 'weixin',
    presets: [
      { id: 'weixin', name: '微信通道' },
      { id: 'minimal', broken: 'roster missing' },
    ],
  })
  assert.match(text, /本会话：standard/)
  assert.match(text, /本 peer 覆盖：minimal/)
  assert.match(text, /全局默认：weixin/)
  assert.match(text, /可选：weixin 微信通道、minimal（当前不可用）/)
  assert.match(text, /\/preset reset/)

  // No override: the peer follows the global default (`/preset reset`).
  const plain = formatPresetInfo({ session: 'weixin', configured: 'weixin', presets: [] })
  assert.match(plain, /本 peer 覆盖：未单独设置（跟随全局）/)
  assert.doesNotMatch(plain, /可选：/)
})

test('status prefers the preset the running session records', () => {
  const text = formatStatus({ peer: PEER, presetId: 'minimal', sessionPreset: 'standard' })
  assert.match(text, /预设：standard/)
})
