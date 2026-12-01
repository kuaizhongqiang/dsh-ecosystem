import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createAccountStore } from '../src/accounts.mjs'
import { createLogger } from '../src/log.mjs'
import { createWeixinHost, apply } from '../src/index.mjs'
import { FakeContext } from './bridge-helpers.mjs'

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-host-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

class HostContext extends FakeContext {
  constructor() {
    super()
    this.toolDefs = new Map()
    this.cliRegistrations = []
    this.effects = []
    this.provided = {}
    this.tools = {
      register: (definition) => {
        this.toolDefs.set(definition.name, definition)
        return () => this.toolDefs.delete(definition.name)
      },
    }
    this.cliAccounts = {
      register: (registration) => {
        this.cliRegistrations.push(registration)
        return { dispose: async () => {} }
      },
    }
    // The approval answerer registers on the agent-scoped context in setup.
    const withOn = (setup) =>
      typeof setup === 'function'
        ? (scope, agent) => setup({ ...(scope ?? {}), on: () => () => {} }, agent)
        : setup
    const originalCreate = this.agents.create.bind(this.agents)
    const originalResume = this.agents.resume.bind(this.agents)
    this.agents.create = (options) => originalCreate({ ...options, setup: withOn(options.setup) })
    this.agents.resume = (options) => originalResume({ ...options, setup: withOn(options.setup) })
  }

  effect(callback) {
    const disposer = callback()
    this.effects.push(disposer)
    return () => disposer?.()
  }

  provide(name, value) {
    this.provided[name] = value
    this[name] = value
  }

  get(name) {
    return this[name]
  }
}

function configFor(dir, overrides = {}) {
  return {
    enabled: true,
    workspace: join(dir, 'workspace'),
    defaultPreset: 'standard',
    model: '',
    streaming: { enabled: true, minIntervalMs: 2500, maxChunksPerTurn: 4, placeholderAfterMs: 4000 },
    flow: { autoNewIdleDays: 7, autoNewTurns: 200, idleDisposeMinutes: 30 },
    security: {
      allowlist: [],
      approvalTimeoutMs: 60_000,
      maxApprovalsPerTurn: 3,
      dailyInbound: 200,
      dailyOutbound: 200,
      mediaMaxBytes: 25 * 1024 * 1024,
      denyToolPrefixes: [],
    },
    notify: {
      onTurnEnd: false,
      onError: true,
      summaryOnNextInbound: true,
      windowMs: 86_400_000,
      summaryMaxRecords: 20,
      summaryMaxChars: 2000,
      quietHours: '',
    },
    log: { level: 'debug' },
    ...overrides,
  }
}

function fakeTimers() {
  const intervals = []
  const cleared = []
  return {
    intervals,
    cleared,
    timers: {
      setInterval(fn, ms) {
        const id = { id: intervals.length + 1, fn, ms }
        intervals.push(id)
        return id
      },
      clearInterval(id) {
        cleared.push(id)
      },
      setTimeout,
      clearTimeout,
    },
  }
}

async function makeStore(t, home) {
  const store = createAccountStore({ dshHome: home, log: () => {} })
  await store.load()
  await store.upsert({
    id: 'bot-1',
    botId: 'bot-1@im.bot',
    botToken: 'secret-token',
    baseurl: 'https://ilinkai.weixin.qq.com',
    owner: 'owner@im.wechat',
    label: '测试微信',
    status: 'connected',
    default: true,
  })
  return store
}

function neverResolveApi(message, { contextToken = 'ctx-1', cursor = 'cursor-1' } = {}) {
  let first = true
  const calls = []
  const api = {
    async getUpdates({ signal }) {
      calls.push(signal)
      if (first) {
        first = false
        return {
          ret: 0,
          msgs: [
            {
              message_id: 'msg-1',
              message_type: 1,
              from_user_id: 'owner@im.wechat',
              to_user_id: 'bot-1@im.bot',
              create_time_ms: 1796000000000,
              context_token: contextToken,
              item_list: [{ type: 1, text_item: { text: message } }],
            },
          ],
          get_updates_buf: cursor,
        }
      }
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
          return
        }
        signal?.addEventListener(
          'abort',
          () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          },
          { once: true },
        )
      })
    },
    async sendMessage() {
      return { ret: 0, message_id: 'out-1' }
    },
    async sendTyping() {
      return { ret: 0 }
    },
  }
  return { api, calls }
}

test('the plugin loads without the protocol layer, registers tools/connector and closes cleanly', async (t) => {
  const home = await tempDir(t)
  const ctx = new HostContext()
  const store = await makeStore(t, home)
  const clock = fakeTimers()
  const logger = createLogger({ file: null })
  const host = await createWeixinHost({
    ctx,
    config: configFor(home),
    dshHome: home,
    store,
    protocol: null,
    logger,
    timers: clock.timers,
  })
  await host.start()

  assert.equal(host.protocolReady, false)
  assert.equal(host.status().protocol, 'unavailable')
  assert.equal(host.status().accounts.length, 1)
  assert.equal(host.status().accounts[0].id, 'bot-1')
  assert.ok(ctx.toolDefs.has('wechat_send_text'))
  assert.ok(ctx.toolDefs.has('wechat_send_media'))
  assert.ok(ctx.toolDefs.has('wechat_list_chats'))
  assert.ok(ctx.toolDefs.has('wechat_status'))
  assert.ok(ctx.toolDefs.has('wechat_login'))
  assert.equal(ctx.cliRegistrations.length, 1)
  assert.equal(ctx.cliRegistrations[0].name, 'weixin')
  assert.equal(clock.intervals.length, 1)

  const login = await host.login()
  assert.equal(login.ok, false)
  assert.equal(login.status, 'protocol-unavailable')

  await host.close()
  assert.equal(clock.cleared.length, 1)
  assert.equal(host.status().pending, 0)
  await host.close()
})

test('an inbound message creates a session, is delivered, and persists cursor/context token', async (t) => {
  const home = await tempDir(t)
  const ctx = new HostContext()
  const store = await makeStore(t, home)
  const { api } = neverResolveApi('hello from WeChat')
  const protocol = {
    createIlinkApi: () => api,
    createQrLogin: () => {
      throw new Error('not used')
    },
  }
  const host = await createWeixinHost({
    ctx,
    config: configFor(home),
    dshHome: home,
    store,
    protocol,
    logger: createLogger({ file: null }),
    timers: fakeTimers().timers,
  })
  await host.start()

  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const agents = [...ctx.liveAgents.values()]
    if (agents.length > 0 && agents[0].followups.length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const agent = [...ctx.liveAgents.values()][0]
  assert.ok(agent, 'bridge should create an agent')
  assert.equal(agent.followups.length, 1)
  assert.equal(agent.followups[0].content[0].text, 'hello from WeChat')
  while (Date.now() < deadline && store.get('bot-1').cursor !== 'cursor-1') {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(store.get('bot-1').cursor, 'cursor-1')
  assert.equal(store.getContextToken('bot-1', 'owner@im.wechat'), 'ctx-1')
  assert.equal(store.lastInboundAt('bot-1:owner@im.wechat') > 0, true)

  await host.close()
  assert.equal(agent.disposed, true)
})

test('-14 pauses the account and marks it needs-login', async (t) => {
  const home = await tempDir(t)
  const ctx = new HostContext()
  const store = await makeStore(t, home)
  const protocol = {
    createIlinkApi: () => ({
      async getUpdates() {
        return { ret: -14, errcode: -14, errmsg: 'token expired' }
      },
      async sendMessage() {
        return { ret: 0 }
      },
    }),
  }
  const host = await createWeixinHost({
    ctx,
    config: configFor(home),
    dshHome: home,
    store,
    protocol,
    logger: createLogger({ file: null }),
    timers: fakeTimers().timers,
  })
  await host.start()

  const deadline = Date.now() + 2000
  while (Date.now() < deadline && store.get('bot-1').status !== 'needs-login') {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(store.get('bot-1').status, 'needs-login')
  assert.equal(host.status().accounts[0].status, 'needs-login')
  assert.equal(host.status().accounts[0].connection, 'needs-login')
  await host.close()
})

test('config enabled=false keeps tools registered but starts no poller', async (t) => {
  const home = await tempDir(t)
  const ctx = new HostContext()
  const store = await makeStore(t, home)
  const { api } = neverResolveApi('ignored')
  const protocol = { createIlinkApi: () => api }
  const host = await createWeixinHost({
    ctx,
    config: configFor(home, { enabled: false }),
    dshHome: home,
    store,
    protocol,
    logger: createLogger({ file: null }),
    timers: fakeTimers().timers,
  })
  await host.start()
  assert.equal(host.status().enabled, false)
  assert.equal(host.status().pollers.length, 0)
  assert.ok(ctx.toolDefs.has('wechat_send_text'))
  await host.close()
})

test('apply registers a lifecycle effect that closes the host and its timers', async (t) => {
  const home = await tempDir(t)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  const ctx = new HostContext()
  await apply(ctx, configFor(home))
  assert.ok(ctx.provided.weixin, 'ctx.provide(weixin) should expose the service')
  assert.equal(ctx.effects.length, 1)
  const status = ctx.provided.weixin.status()
  assert.equal(status.protocol, 'ready')
  await ctx.effects[0]()
  assert.equal(ctx.provided.weixin.status().pending, 0)
})

test('accounts.json never contains the QR display link', async (t) => {
  const home = await tempDir(t)
  const ctx = new HostContext()
  const store = await makeStore(t, home)
  const host = await createWeixinHost({
    ctx,
    config: configFor(home),
    dshHome: home,
    store,
    protocol: null,
    logger: createLogger({ file: null }),
    timers: fakeTimers().timers,
  })
  await host.start()
  await host.close()
  const body = await readFile(join(home, 'weixin', 'accounts.json'), 'utf8')
  assert.equal(body.includes('qrcode'), false)
})

test('wechat_login stores a scanned account and starts its poller', async (t) => {
  const home = await tempDir(t)
  const ctx = new HostContext()
  const store = createAccountStore({ dshHome: home, log: () => {} })
  await store.load()
  const { api } = neverResolveApi('unused')
  const protocol = {
    createIlinkApi: () => api,
    createQrLogin: () => ({
      async start() {
        return { qrcodeImgContent: 'https://weixin.qq.com/qr', expiresAt: 1796000000000 }
      },
      async wait() {
        return {
          connected: true,
          credentials: {
            botToken: 'new-token',
            botId: 'bot-new',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            userId: 'new-owner@im.wechat',
          },
        }
      },
      submitVerifyCode() {},
    }),
  }
  const host = await createWeixinHost({
    ctx,
    config: configFor(home),
    dshHome: home,
    store,
    protocol,
    logger: createLogger({ file: null }),
    timers: fakeTimers().timers,
  })
  await host.start()
  const login = await host.login()
  assert.equal(login.ok, true)
  assert.equal(login.status, 'waiting')
  assert.equal(login.url, 'https://weixin.qq.com/qr')

  const deadline = Date.now() + 2000
  while (Date.now() < deadline && store.getByBotId('bot-new') === null) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const account = store.getByBotId('bot-new')
  assert.ok(account)
  assert.equal(account.botToken, 'new-token')
  assert.equal(account.owner, 'new-owner@im.wechat')
  assert.equal(store.connectorAccount().state, 'in')
  assert.equal(host.status().accounts[0].id, 'bot-new')
  await host.close()
})

test('the merged protocol layer exposes the expected seam', async () => {
  const { loadProtocolLayer } = await import('../src/protocol-loader.mjs')
  const layer = await loadProtocolLayer()
  assert.ok(layer)
  assert.equal(typeof layer.createIlinkApi, 'function')
  assert.equal(typeof layer.createQrLogin, 'function')
})

test('wechat_send_text defaults to the real owner id and sends through the API', async (t) => {
  const home = await tempDir(t)
  const ctx = new HostContext()
  const store = await makeStore(t, home)
  const sent = []
  const protocol = {
    createIlinkApi: () => ({
      async getUpdates({ signal }) {
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          }
          if (signal?.aborted) onAbort()
          else signal?.addEventListener('abort', onAbort, { once: true })
        })
      },
      async sendMessage({ body }) {
        sent.push(body)
        return { ret: 0, message_id: 'out-1', context_token: 'ctx-2' }
      },
      async sendTyping() {
        return { ret: 0 }
      },
    }),
  }
  const host = await createWeixinHost({
    ctx,
    config: configFor(home),
    dshHome: home,
    store,
    protocol,
    logger: createLogger({ file: null }),
    timers: fakeTimers().timers,
  })
  await host.start()
  const tool = ctx.toolDefs.get('wechat_send_text')
  const result = await tool.execute({ text: 'hello owner' }, { signal: new AbortController().signal })
  assert.equal(result.ok, true)
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && sent.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(sent.length, 1)
  assert.equal(sent[0].msg.to_user_id, 'owner@im.wechat')
  assert.equal(sent[0].msg.item_list[0].text_item.text, 'hello owner')
  await host.close()
})

test('a non-allowlisted stranger is dropped before media download', async (t) => {
  const home = await tempDir(t)
  const ctx = new HostContext()
  const store = await makeStore(t, home)
  let fetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    fetchCalls += 1
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
  }
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  let first = true
  const protocol = {
    createIlinkApi: () => ({
      async getUpdates({ signal }) {
        if (first) {
          first = false
          return {
            ret: 0,
            msgs: [
              {
                message_id: 'stranger-1',
                message_type: 1,
                from_user_id: 'stranger@im.wechat',
                context_token: 'ctx-stranger',
                item_list: [
                  {
                    type: 2,
                    image_item: {
                      media: {
                        encrypt_query_param: 'media-1',
                        aes_key: Buffer.from('00112233445566778899aabbccddeeff').toString('base64'),
                      },
                    },
                  },
                ],
              },
              {
                message_id: 'owner-1',
                message_type: 1,
                from_user_id: 'owner@im.wechat',
                context_token: 'ctx-owner',
                item_list: [{ type: 1, text_item: { text: 'hello' } }],
              },
            ],
            get_updates_buf: 'cursor-allow',
          }
        }
        return new Promise((resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              const error = new Error('aborted')
              error.name = 'AbortError'
              reject(error)
            },
            { once: true },
          )
        })
      },
      async sendMessage() {
        return { ret: 0 }
      },
    }),
  }
  const host = await createWeixinHost({
    ctx,
    config: configFor(home),
    dshHome: home,
    store,
    protocol,
    logger: createLogger({ file: null }),
    timers: fakeTimers().timers,
  })
  await host.start()
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && store.get('bot-1').cursor !== 'cursor-allow') {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(fetchCalls, 0)
  assert.equal(store.get('bot-1').cursor, 'cursor-allow')
  const agent = [...ctx.liveAgents.values()][0]
  assert.ok(agent)
  assert.equal(agent.followups[0].content[0].text, 'hello')
  assert.equal(store.getContextToken('bot-1', 'stranger@im.wechat'), null)
  await host.close()
})
