/** Offline unit tests for the Weixin tool face (issue #74, docs/010-tools.md). */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  MAX_LISTED_CHATS,
  TOOL_NAMES,
  WeixinToolError,
  createWeixinTools,
  maskPeerId,
  registerWeixinTools,
} from '../src/tools.mjs'

const OWNER = 'o9cq-owner@im.wechat'
const FRIEND = 'wx12-friend@im.wechat'
const OTHER = 'o9cq-other@im.wechat'
const NOW = 1_796_000_000_000

class FakeRuntime {
  constructor(options = {}) {
    this.accountList = options.accounts ?? [
      {
        id: 'acct-1',
        owner: OWNER,
        status: 'connected',
        lastInboundAt: NOW - 60_000,
        default: true,
      },
    ]
    this.chatsByAccount = options.chatsByAccount ?? {}
    this.statusByAccount = options.statusByAccount ?? {}
    this.pendingByAccount = options.pendingByAccount ?? {}
    this.sendTextResult = options.sendTextResult
    this.sendMediaResult = options.sendMediaResult
    this.sentText = []
    this.sentMedia = []
    this.statusCalls = []
  }

  async accounts() {
    return this.accountList.map((account) => ({ ...account }))
  }

  async chats(accountId) {
    return (this.chatsByAccount[accountId] ?? []).map((chat) => ({ ...chat }))
  }

  async sendText(account, peerUserId, text, options) {
    this.sentText.push({ account, peerUserId, text, signal: options?.signal })
    return (
      this.sendTextResult ?? {
        ok: true,
        messageIds: ['msg-1'],
        segments: 1,
        delivered: 1,
        queued: 0,
      }
    )
  }

  async sendMedia(account, peerUserId, media, options) {
    this.sentMedia.push({ account, peerUserId, media, signal: options?.signal })
    return (
      this.sendMediaResult ?? {
        ok: true,
        messageIds: ['media-1'],
        segments: 1,
        delivered: 1,
        queued: 0,
      }
    )
  }

  async pending(accountId) {
    return this.pendingByAccount[accountId] ?? 0
  }

  async status(account) {
    this.statusCalls.push(account.id)
    return this.statusByAccount[account.id] ?? {}
  }
}

function tools(runtime, config) {
  return createWeixinTools({ runtime, config: { now: () => NOW, ...config } })
}

function toolByName(defs, name) {
  const def = defs.find((candidate) => candidate.name === name)
  assert.ok(def, `missing tool ${name}`)
  return def
}

async function call(def, args, exec = {}) {
  return def.execute(args, { signal: new AbortController().signal, ...exec })
}

async function makeRoot(t, prefix = 'dsh-weixin-tools-') {
  const root = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  return root
}

async function makeWorkspace(t) {
  const root = await makeRoot(t)
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  return { root, workspace }
}

function mediaConfig(workspace) {
  return { workspace, mediaRoots: [workspace], mediaMaxBytes: 1024 }
}

test('registers exactly four tools on ctx.tools and disposes once', () => {
  const runtime = new FakeRuntime()
  const registered = []
  const ctx = {
    tools: {
      register(tool) {
        registered.push(tool)
        return () => {
          const index = registered.indexOf(tool)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
  }
  const dispose = registerWeixinTools(ctx, { runtime, config: {} })
  assert.deepEqual(registered.map((tool) => tool.name), TOOL_NAMES)
  assert.equal(new Set(TOOL_NAMES).size, 4)
  dispose()
  dispose()
  assert.equal(registered.length, 0)
})

test('tool descriptions stay concise and every definition is registry-shaped', () => {
  const defs = tools(new FakeRuntime())
  assert.deepEqual(defs.map((def) => def.name), TOOL_NAMES)
  for (const def of defs) {
    assert.equal(typeof def.description, 'string')
    assert.ok(def.description.length <= 200, `${def.name} description is too long`)
    assert.equal(def.parameters.type, 'object')
    assert.equal(def.output.schema.type, 'object')
    assert.equal(typeof def.output.render, 'function')
    assert.equal(typeof def.execute, 'function')
    const rendered = def.output.render({}, def.name === 'wechat_status'
      ? { enabled: true, accounts: [] }
      : def.name === 'wechat_list_chats'
        ? { count: 0, chats: [] }
        : { ok: true, messageIds: ['m'], segments: 1, delivered: 1, queued: 0 })
    assert.equal(rendered[0].type, 'text')
    assert.equal(typeof rendered[0].text, 'string')
  }
})

test('default recipient is the account owner and messageIds are returned', async () => {
  const runtime = new FakeRuntime()
  const defs = tools(runtime)
  const result = await call(toolByName(defs, 'wechat_send_text'), { text: 'hello' })
  assert.equal(result.ok, true)
  assert.equal(result.messageId, 'msg-1')
  assert.deepEqual(result.messageIds, ['msg-1'])
  assert.equal(runtime.sentText.length, 1)
  assert.equal(runtime.sentText[0].peerUserId, OWNER)
  assert.equal(runtime.sentText[0].account.id, 'acct-1')
  assert.equal(runtime.sentText[0].text, 'hello')

  await call(toolByName(defs, 'wechat_send_text'), { text: 'x', to: 'owner' })
  await call(toolByName(defs, 'wechat_send_text'), { text: 'y', to: `acct-1:${OWNER}` })
  assert.deepEqual(
    runtime.sentText.slice(1).map((entry) => entry.peerUserId),
    [OWNER, OWNER],
  )
})

test('known non-owner chats are allowed and unknown recipients are rejected before send', async () => {
  const runtime = new FakeRuntime({
    chatsByAccount: { 'acct-1': [{ peerUserId: FRIEND, lastActiveAt: NOW }] },
  })
  const defs = tools(runtime)
  await call(toolByName(defs, 'wechat_send_text'), { text: 'hi', to: FRIEND })
  assert.equal(runtime.sentText[0].peerUserId, FRIEND)
  await call(toolByName(defs, 'wechat_send_text'), { text: 'masked', to: maskPeerId(FRIEND) })
  assert.equal(runtime.sentText[1].peerUserId, FRIEND)

  const before = runtime.sentText.length
  await assert.rejects(
    call(toolByName(defs, 'wechat_send_text'), { text: 'hi', to: OTHER }),
    (err) => err instanceof WeixinToolError && err.code === 'UNKNOWN_RECIPIENT',
  )
  await assert.rejects(
    call(toolByName(defs, 'wechat_send_text'), { text: 'hi', to: `acct-2:${FRIEND}` }),
    (err) => err instanceof WeixinToolError && err.code === 'UNKNOWN_RECIPIENT',
  )
  assert.equal(runtime.sentText.length, before)
})

test('ambiguous masked recipients are rejected while exact known ids still work', async () => {
  const runtime = new FakeRuntime({
    chatsByAccount: {
      'acct-1': [
        { peerUserId: 'o9cq-alpha@im.wechat', lastActiveAt: NOW },
        { peerUserId: 'o9cq-beta@im.wechat', lastActiveAt: NOW - 1 },
      ],
    },
  })
  const defs = tools(runtime)
  const send = toolByName(defs, 'wechat_send_text')
  await assert.rejects(
    call(send, { text: 'x', to: 'o9cq***@im.wechat' }),
    (err) => err.code === 'UNKNOWN_RECIPIENT',
  )
  await call(send, { text: 'x', to: 'o9cq-alpha@im.wechat' })
  assert.equal(runtime.sentText[0].peerUserId, 'o9cq-alpha@im.wechat')
})

test('account selection rejects unknown ids and reports missing account/owner', async () => {
  const runtime = new FakeRuntime()
  const defs = tools(runtime)
  await assert.rejects(
    call(toolByName(defs, 'wechat_send_text'), { text: 'x', account: 'acct-9' }),
    (err) => err.code === 'UNKNOWN_ACCOUNT',
  )

  const noOwner = new FakeRuntime({
    accounts: [{ id: 'acct-1', owner: null, status: 'needs-login', default: true }],
  })
  await assert.rejects(
    call(toolByName(tools(noOwner), 'wechat_send_text'), { text: 'x' }),
    (err) => err.code === 'NO_OWNER',
  )

  const noAccount = new FakeRuntime({ accounts: [] })
  await assert.rejects(
    call(toolByName(tools(noAccount), 'wechat_send_text'), { text: 'x' }),
    (err) => err.code === 'NO_ACCOUNT',
  )
})

test('disabled tools reject sends but status remains readable', async () => {
  const runtime = new FakeRuntime()
  const defs = tools(runtime, { enabled: false })
  await assert.rejects(
    call(toolByName(defs, 'wechat_send_text'), { text: 'x' }),
    (err) => err.code === 'DISABLED',
  )
  assert.equal(runtime.sentText.length, 0)
  const status = await call(toolByName(defs, 'wechat_status'))
  assert.equal(status.enabled, false)
})

test('text arguments are validated and credential-shaped text is blocked', async () => {
  const runtime = new FakeRuntime()
  const defs = tools(runtime)
  const send = toolByName(defs, 'wechat_send_text')
  await assert.rejects(call(send, {}), (err) => err.code === 'INVALID_ARGUMENTS')
  await assert.rejects(call(send, { text: '   ' }), (err) => err.code === 'INVALID_ARGUMENTS')
  await assert.rejects(call(send, { text: 42 }), (err) => err.code === 'INVALID_ARGUMENTS')
  await assert.rejects(
    call(send, { text: 'x', unexpected: true }),
    (err) => err.code === 'INVALID_ARGUMENTS',
  )

  await assert.rejects(
    call(send, { text: 'key sk-abcdefghijklmnopqrstuvwx' }),
    (err) => err.code === 'SENSITIVE_CONTENT',
  )
  await assert.rejects(
    call(send, { text: `Authorization: Bearer ${'a'.repeat(24)}` }),
    (err) => err.code === 'SENSITIVE_CONTENT',
  )
  assert.equal(runtime.sentText.length, 0)

  const lenient = tools(runtime, { blockSecrets: false })
  const result = await call(toolByName(lenient, 'wechat_send_text'), {
    text: 'key sk-abcdefghijklmnopqrstuvwx',
  })
  assert.equal(result.ok, true)
})

test('aborted calls do not send', async () => {
  const runtime = new FakeRuntime()
  const defs = tools(runtime)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    call(toolByName(defs, 'wechat_send_text'), { text: 'x' }, { signal: controller.signal }),
    (err) => err.name === 'AbortError',
  )
  assert.equal(runtime.sentText.length, 0)
})

test('local media accepts a file inside the workspace', async (t) => {
  const { workspace } = await makeWorkspace(t)
  await writeFile(join(workspace, 'photo.png'), 'png-bytes')
  const runtime = new FakeRuntime()
  const defs = tools(runtime, mediaConfig(workspace))
  const result = await call(toolByName(defs, 'wechat_send_media'), { path: 'photo.png' })
  assert.equal(result.ok, true)
  assert.equal(runtime.sentMedia.length, 1)
  assert.deepEqual(runtime.sentMedia[0].media, {
    path: resolve(workspace, 'photo.png'),
    kind: 'image',
    size: 9,
  })
  assert.equal(runtime.sentMedia[0].peerUserId, OWNER)
})

test('path traversal and symlink escapes are rejected', async (t) => {
  const { root, workspace } = await makeWorkspace(t)
  const outside = join(root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'secret.txt'), 'secret')
  await writeFile(join(workspace, 'ok.txt'), 'ok')

  const runtime = new FakeRuntime()
  const defs = tools(runtime, mediaConfig(workspace))
  const send = toolByName(defs, 'wechat_send_media')

  await assert.rejects(
    call(send, { path: '../outside/secret.txt' }),
    (err) => err.code === 'PATH_NOT_ALLOWED',
  )
  await assert.rejects(
    call(send, { path: join(outside, 'secret.txt') }),
    (err) => err.code === 'PATH_NOT_ALLOWED',
  )

  try {
    await symlink(join(outside, 'secret.txt'), join(workspace, 'link.txt'))
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      t.skip('symlinks are unavailable in this environment')
      return
    }
    throw err
  }
  await assert.rejects(
    call(send, { path: 'link.txt' }),
    (err) => err.code === 'PATH_NOT_ALLOWED',
  )

  await assert.rejects(call(send, { path: 'missing.txt' }), (err) => err.code === 'MEDIA_NOT_FOUND')
  await assert.rejects(call(send, { path: '.' }), (err) => err.code === 'MEDIA_NOT_A_FILE')
  assert.equal(runtime.sentMedia.length, 0)
})

test('media size limit and source selection are enforced', async (t) => {
  const { workspace } = await makeWorkspace(t)
  await writeFile(join(workspace, 'small.txt'), '1234')
  await writeFile(join(workspace, 'large.txt'), '12345')
  const runtime = new FakeRuntime()
  const defs = tools(runtime, { workspace, mediaRoots: [workspace], mediaMaxBytes: 4 })
  const send = toolByName(defs, 'wechat_send_media')

  await assert.rejects(call(send, {}), (err) => err.code === 'INVALID_MEDIA_SOURCE')
  await assert.rejects(
    call(send, { path: 'small.txt', url: 'https://example.com/a.png' }),
    (err) => err.code === 'INVALID_MEDIA_SOURCE',
  )
  await assert.rejects(
    call(send, { path: 'large.txt' }),
    (err) => err.code === 'MEDIA_TOO_LARGE',
  )
  await assert.rejects(
    call(send, { path: 'small.txt', kind: 'sticker' }),
    (err) => err.code === 'INVALID_ARGUMENTS',
  )
  const result = await call(send, { path: 'small.txt', kind: 'file' })
  assert.equal(result.ok, true)
  assert.equal(runtime.sentMedia[0].media.kind, 'file')
  assert.equal(runtime.sentMedia[0].media.size, 4)
})

test('media URLs are scheme/host checked and kinds are inferred', async () => {
  const runtime = new FakeRuntime()
  const defs = tools(runtime, { mediaRoots: ['/nonexistent-weixin-root'] })
  const send = toolByName(defs, 'wechat_send_media')

  for (const url of [
    'file:///etc/passwd',
    'https://user:pass@example.com/a.png',
    'http://127.0.0.1/a.png',
    'http://localhost/a.png',
    'http://10.0.0.1/a.png',
    'http://[::1]/a.png',
    'not a url',
  ]) {
    await assert.rejects(call(send, { url }), (err) => err.code === 'INVALID_URL', url)
  }
  const image = await call(send, { url: 'https://example.com/path/photo.JPG' })
  assert.equal(image.ok, true)
  assert.equal(runtime.sentMedia[0].media.kind, 'image')
  assert.equal(runtime.sentMedia[0].media.url, 'https://example.com/path/photo.JPG')
  assert.equal(runtime.sentMedia[0].media.path, undefined)

  const file = await call(send, { url: 'https://example.com/path/report' })
  assert.equal(file.ok, true)
  assert.equal(runtime.sentMedia[1].media.kind, 'file')
})

test('list_chats masks peer ids, includes owners, sorts and caps at 20', async () => {
  const chats = Array.from({ length: 25 }, (_, index) => ({
    peerUserId: `o9cq-chat-${index}@im.wechat`,
    lastActiveAt: NOW - index * 1000,
  }))
  const runtime = new FakeRuntime({
    accounts: [
      { id: 'acct-1', owner: OWNER, status: 'connected', lastInboundAt: NOW - 500 },
      { id: 'acct-2', owner: OTHER, status: 'connected', lastInboundAt: NOW - 100 },
    ],
    chatsByAccount: { 'acct-1': chats, 'acct-2': [] },
  })
  const defs = tools(runtime)
  const result = await call(toolByName(defs, 'wechat_list_chats'))
  assert.equal(result.count, MAX_LISTED_CHATS)
  assert.equal(result.chats.length, MAX_LISTED_CHATS)
  assert.ok(result.chats.some((chat) => chat.isOwner && chat.account === 'acct-1'))
  assert.ok(result.chats.some((chat) => chat.isOwner && chat.account === 'acct-2'))
  for (const chat of result.chats) {
    assert.ok(chat.peer.startsWith('o9cq***@'), chat.peer)
    assert.ok(!chat.peer.includes('owner@'))
  }
  const timestamps = result.chats.map((chat) => chat.lastActiveAt)
  assert.deepEqual(timestamps, [...timestamps].sort((left, right) => right - left))
  assert.equal(maskPeerId(OWNER), 'o9cq***@im.wechat')
})

test('status reports connection, window, queue and never exposes credentials', async () => {
  const runtime = new FakeRuntime({
    accounts: [
      {
        id: 'acct-1',
        owner: OWNER,
        status: 'connected',
        lastInboundAt: NOW - 500,
        token: 'do-not-leak',
        default: true,
      },
      {
        id: 'acct-2',
        owner: null,
        status: 'needs-login',
        lastInboundAt: null,
      },
    ],
    statusByAccount: {
      'acct-1': { connection: 'reconnecting', windowRemainingMs: 120_000 },
    },
    pendingByAccount: { 'acct-1': 3, 'acct-2': 0 },
  })
  const defs = tools(runtime, { windowMs: 1000 })
  const result = await call(toolByName(defs, 'wechat_status'))
  assert.equal(result.enabled, true)
  const first = result.accounts[0]
  assert.equal(first.id, 'acct-1')
  assert.equal(first.status, 'reconnecting')
  assert.equal(first.windowRemainingMs, 120_000)
  assert.equal(first.queueLength, 3)
  assert.equal(first.owner, 'o9cq***@im.wechat')
  const second = result.accounts[1]
  assert.equal(second.status, 'needs-login')
  assert.equal(second.windowRemainingMs, null)
  assert.equal(second.owner, null)
  assert.ok(!JSON.stringify(result).includes('do-not-leak'))
  assert.ok(runtime.statusCalls.includes('acct-1'))
})

test('window remaining falls back to last inbound plus 24h', async () => {
  const runtime = new FakeRuntime({
    accounts: [
      { id: 'acct-1', owner: OWNER, status: 'connected', lastInboundAt: NOW - 500, default: true },
    ],
    pendingByAccount: { 'acct-1': 1 },
  })
  const defs = tools(runtime, { windowMs: 1000 })
  const result = await call(toolByName(defs, 'wechat_status'))
  assert.equal(result.accounts[0].windowRemainingMs, 500)
})

test('structured send failures are returned rather than thrown', async () => {
  const runtime = new FakeRuntime({
    sendTextResult: {
      ok: false,
      segments: 1,
      delivered: 0,
      queued: 1,
      errors: [{ code: '-2', message: 'window expired' }],
    },
  })
  const defs = tools(runtime)
  const result = await call(toolByName(defs, 'wechat_send_text'), { text: 'x' })
  assert.equal(result.ok, false)
  assert.equal(result.queued, 1)
  assert.deepEqual(result.error, { code: '-2', message: 'window expired' })
  const rendered = toolByName(defs, 'wechat_send_text').output.render({}, result)
  assert.match(rendered[0].text, /Queued for later delivery/)
})
