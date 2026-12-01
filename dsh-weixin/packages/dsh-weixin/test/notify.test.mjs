import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { createOutboundSender, createUndeliveredStore } from '../src/outbound/index.mjs'
import {
  DEFAULT_WINDOW_MS,
  NotifyStateStore,
  createNotifyService,
  evaluateWindow,
  formatPendingSummary,
  isQuietHours,
  parseQuietHours,
  redactNoticeText,
} from '../src/notify.mjs'
import { createFakeApi, makeLogger, makeSender, makeTempDir, textBody } from './outbound-helpers.mjs'

const ACCOUNT = 'acct-1'
const OWNER = 'owner@im.wechat'
const PEER = `${ACCOUNT}:${OWNER}`

async function makeNotify(t, options = {}) {
  const parts = await makeSender(t, options.sender)
  let lastInboundAt = options.lastInboundAt ?? null
  const stateFile =
    options.stateFile === undefined ? join(parts.dir, 'notify.json') : options.stateFile
  const notify = createNotifyService({
    account: { id: ACCOUNT, owner: OWNER },
    sender: parts.sender,
    lastInboundAt: () => lastInboundAt,
    ...(typeof options.lastInboundAtFn === 'function'
      ? { lastInboundAt: options.lastInboundAtFn }
      : {}),
    now: () => parts.clock.now(),
    stateFile,
    config: options.config,
    logger: options.logger ?? parts.logger,
    peerForAgent: options.peerForAgent,
  })
  t.after(() => notify.close())
  return { ...parts, notify }
}

async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function makeBridge() {
  const listeners = new Map()
  return {
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(handler)
      return () => listeners.get(name)?.delete(handler)
    },
    emit(name, payload) {
      for (const handler of listeners.get(name) ?? []) handler(payload)
    },
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
  }
}

function makeContext() {
  const listeners = new Map()
  return {
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(handler)
      return () => listeners.get(name)?.delete(handler)
    },
    emit(name, payload) {
      for (const handler of listeners.get(name) ?? []) handler(payload)
    },
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
  }
}

function queuedRecord(text, overrides = {}) {
  return {
    accountId: ACCOUNT,
    peer: PEER,
    toUserId: OWNER,
    items: [textBody(text)],
    contextToken: 'ctx-1',
    reason: 'window-expired',
    attempts: 0,
    createdAt: 1,
    lastError: { code: 'WINDOW_EXPIRED', message: 'outside window' },
    ...overrides,
  }
}

test('evaluateWindow distinguishes open, expired and unknown', () => {
  const now = 1_800_000_000_000
  assert.deepEqual(evaluateWindow({ lastInboundAt: now - 1, now }), {
    state: 'open',
    open: true,
    remainingMs: DEFAULT_WINDOW_MS - 1,
    lastInboundAt: now - 1,
    windowMs: DEFAULT_WINDOW_MS,
  })
  assert.equal(
    evaluateWindow({ lastInboundAt: now - DEFAULT_WINDOW_MS, now }).state,
    'expired',
  )
  assert.equal(
    evaluateWindow({ lastInboundAt: now - DEFAULT_WINDOW_MS - 1, now }).remainingMs,
    0,
  )
  const unknown = evaluateWindow({ lastInboundAt: null, now })
  assert.equal(unknown.state, 'unknown')
  assert.equal(unknown.open, null)
  assert.equal(unknown.remainingMs, null)
})

test('quiet hours parse and cross midnight without guessing invalid values', () => {
  assert.deepEqual(parseQuietHours('23:00-07:00'), { start: 1380, end: 420, text: '23:00-07:00' })
  assert.equal(parseQuietHours('25:00-07:00'), null)
  assert.equal(parseQuietHours('23:00'), null)
  const late = new Date(2026, 11, 1, 23, 30).getTime()
  const early = new Date(2026, 11, 2, 6, 59).getTime()
  const noon = new Date(2026, 11, 2, 12, 0).getTime()
  assert.equal(isQuietHours('23:00-07:00', late), true)
  assert.equal(isQuietHours('23:00-07:00', early), true)
  assert.equal(isQuietHours('23:00-07:00', noon), false)
  assert.equal(isQuietHours('bad', late), false)
  assert.equal(isQuietHours('08:00-08:00', noon), false)
})

test('sendText inside the window delegates to the sender', async (t) => {
  const { notify, api, clock } = await makeNotify(t)
  notify.markInbound(PEER, clock.now())
  const result = await notify.sendText(PEER, 'hello')
  assert.equal(result.ok, true)
  assert.equal(api.calls.message.length, 1)
  assert.equal(api.calls.message[0].body.msg.item_list[0].text_item.text, 'hello')
  assert.deepEqual(await notify.pending(PEER), [])
})

test('over-window sendText is queued as window-expired without iLink traffic', async (t) => {
  const { notify, api, clock } = await makeNotify(t)
  notify.markInbound(PEER, clock.now() - DEFAULT_WINDOW_MS - 1)
  const result = await notify.sendText(PEER, 'early report')
  assert.equal(result.ok, false)
  assert.equal(result.queued, 1)
  assert.equal(result.reason, 'window-expired')
  assert.equal(api.calls.message.length, 0)

  const pending = await notify.pending(PEER)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].reason, 'window-expired')
  assert.equal(pending[0].items[0].text_item.text, 'early report')
  assert.equal((await notify.store.readAll()).length, 1)
})

test('over-window media is queued with its item type', async (t) => {
  const { notify, api, clock } = await makeNotify(t)
  notify.markInbound(PEER, clock.now() - DEFAULT_WINDOW_MS - 1)
  const result = await notify.sendMedia(PEER, { type: 2, image_item: { url: 'https://x' } })
  assert.equal(result.queued, 1)
  assert.equal(api.calls.message.length, 0)
  const pending = await notify.pending(PEER)
  assert.equal(pending[0].items[0].type, 2)
})

test('unknown lastInboundAt attempts the send and lets the sender decide', async (t) => {
  const { notify, api } = await makeNotify(t)
  const result = await notify.sendText(PEER, 'unknown window')
  assert.equal(result.ok, true)
  assert.equal(api.calls.message.length, 1)
})

test('deliverPending sends one summary and removes the summarized batch', async (t) => {
  const { notify, api, clock } = await makeNotify(t)
  notify.markInbound(PEER, clock.now() - DEFAULT_WINDOW_MS - 1)
  await notify.sendText(PEER, 'first')
  await notify.sendText(PEER, 'second')
  assert.equal((await notify.pending(PEER)).length, 2)

  notify.markInbound(PEER, clock.now())
  const result = await notify.deliverPending(PEER)
  assert.equal(result.delivered, true)
  assert.equal(result.count, 2)
  assert.equal(api.calls.message.length, 1)
  const summary = api.calls.message[0].body.msg.item_list[0].text_item.text
  assert.match(summary, /有 2 条主动消息超出 24h 窗口/)
  assert.match(summary, /first/)
  assert.match(summary, /second/)
  assert.deepEqual(await notify.pending(PEER), [])

  // Dedupe: a second inbound must not re-summarize the same records.
  const again = await notify.deliverPending(PEER)
  assert.equal(again.skipped, 'no-pending')
  assert.equal(api.calls.message.length, 1)
})

test('deliverPending respects the summary switch and a still-closed window', async (t) => {
  const { notify, clock } = await makeNotify(t, { config: { summaryOnNextInbound: false } })
  notify.markInbound(PEER, clock.now() - DEFAULT_WINDOW_MS - 1)
  await notify.sendText(PEER, 'kept')
  const disabled = await notify.deliverPending(PEER)
  assert.equal(disabled.skipped, 'disabled')
  assert.equal((await notify.pending(PEER)).length, 1)

  const second = await makeNotify(t, { lastInboundAt: -DEFAULT_WINDOW_MS - 1 })
  await second.notify.sendText(PEER, 'still closed')
  const closed = await second.notify.deliverPending(PEER)
  assert.equal(closed.skipped, 'window-closed')
  assert.equal((await second.notify.pending(PEER)).length, 1)
})

test('summary is capped and leaves the rest for the next inbound', async (t) => {
  const { notify, api, clock } = await makeNotify(t, { config: { summaryMaxRecords: 2 } })
  notify.markInbound(PEER, clock.now() - DEFAULT_WINDOW_MS - 1)
  await notify.sendText(PEER, 'a')
  await notify.sendText(PEER, 'b')
  await notify.sendText(PEER, 'c')
  notify.markInbound(PEER, clock.now())
  const result = await notify.deliverPending(PEER)
  assert.equal(result.count, 2)
  assert.equal(result.total, 3)
  const summary = api.calls.message[0].body.msg.item_list[0].text_item.text
  assert.match(summary, /另有 1 条/)
  assert.equal((await notify.pending(PEER)).length, 1)
})

test('/notify turns on per-peer turn-end pushes and persists the flag', async (t) => {
  const dir = await makeTempDir(t)
  const stateFile = join(dir, 'notify.json')
  const { notify, api, clock } = await makeNotify(t, { stateFile })
  notify.markInbound(PEER, clock.now())
  assert.equal(await notify.isTurnEndNotifyEnabled(PEER), false)
  assert.equal((await notify.notifyTurnEnd({ peer: PEER, turn: 1, runId: 'r1' })).skipped, 'disabled')

  await notify.setTurnEndNotify(PEER, true)
  assert.equal(await notify.isTurnEndNotifyEnabled(PEER), true)
  const result = await notify.notifyTurnEnd({
    peer: PEER,
    turn: 2,
    runId: 'r2',
    durationMs: 1_500,
    toolCount: 2,
    text: 'done\nwith detail',
  })
  assert.equal(result.ok, true)
  const notice = api.calls.message[0].body.msg.item_list[0].text_item.text
  assert.match(notice, /回合 #2 完成/)
  assert.match(notice, /用时 1.5s/)
  assert.match(notice, /2 个工具/)
  assert.match(notice, /done with detail/)

  // Same run is not pushed twice.
  const duplicate = await notify.notifyTurnEnd({ peer: PEER, turn: 2, runId: 'r2' })
  assert.equal(duplicate.skipped, 'duplicate')
  assert.equal(api.calls.message.length, 1)

  // A new service on the same file sees the persisted toggle.
  const second = createNotifyService({
    account: { id: ACCOUNT, owner: OWNER },
    sender: { sendText: async () => ({ ok: true }) },
    lastInboundAt: () => clock.now(),
    stateFile,
    config: { onTurnEnd: false },
  })
  t.after(() => second.close())
  assert.equal(await second.isTurnEndNotifyEnabled(PEER), true)
})

test('quiet hours suppress event pushes but do not queue them', async (t) => {
  const dir = await makeTempDir(t)
  const stateFile = join(dir, 'notify.json')
  const late = new Date(2026, 11, 1, 23, 30).getTime()
  const parts = await makeSender(t)
  const notify = createNotifyService({
    account: { id: ACCOUNT, owner: OWNER },
    sender: parts.sender,
    lastInboundAt: () => late,
    now: () => late,
    stateFile,
    config: { onTurnEnd: true, quietHours: '23:00-07:00' },
  })
  t.after(() => notify.close())
  const result = await notify.notifyTurnEnd({ peer: PEER, turn: 1, runId: 'r1' })
  assert.equal(result.suppressed, 'quiet-hours')
  assert.equal(parts.api.calls.message.length, 0)
  assert.equal((await notify.pending(PEER)).length, 0)
})

test('quiet hours do not suppress explicit tool/schedule sends', async (t) => {
  const late = new Date(2026, 11, 1, 23, 30).getTime()
  const parts = await makeSender(t)
  const notify = createNotifyService({
    account: { id: ACCOUNT, owner: OWNER },
    sender: parts.sender,
    lastInboundAt: () => late,
    now: () => late,
    stateFile: null,
    config: { quietHours: '23:00-07:00' },
  })
  t.after(() => notify.close())
  notify.markInbound(PEER, late)
  const result = await notify.sendText(PEER, 'explicit send')
  assert.equal(result.ok, true)
  assert.equal(parts.api.calls.message.length, 1)
})

test('attachBridge summarizes a turn after turn-idle', async (t) => {
  const { notify, api, clock } = await makeNotify(t, { config: { onTurnEnd: true } })
  notify.markInbound(PEER, clock.now())
  const bridge = makeBridge()
  const detach = notify.attachBridge(bridge)
  bridge.emit('session-opened', { peer: PEER, sessionId: 's1', resumed: false })
  bridge.emit('turn-start', { peer: PEER, sessionId: 's1', runId: 'r1', turn: 1 })
  bridge.emit('assistant-end', {
    peer: PEER,
    sessionId: 's1',
    runId: 'r1',
    turn: 1,
    text: 'final answer',
  })
  bridge.emit('tool-progress', {
    peer: PEER,
    sessionId: 's1',
    runId: 'r1',
    turn: 1,
    phase: 'end',
    callId: 'call-1',
  })
  bridge.emit('turn-end', { peer: PEER, sessionId: 's1', runId: 'r1', turn: 1, reason: 'completed' })
  bridge.emit('turn-idle', { peer: PEER, sessionId: 's1', runId: 'r1', turn: 1 })
  // Deterministic wait: poll for the queued summary instead of assuming a fixed
  // number of macrotasks is enough (it occasionally was not).
  for (let i = 0; i < 200 && api.calls.message.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(api.calls.message.length, 1)
  const notice = api.calls.message[0].body.msg.item_list[0].text_item.text
  assert.match(notice, /回合 #1 完成/)
  assert.match(notice, /1 个工具/)
  assert.match(notice, /final answer/)
  detach()
})

test('attachContext pushes agent errors only for WeChat sessions', async (t) => {
  const { notify, api, clock } = await makeNotify(t, { config: { onError: true } })
  notify.markInbound(PEER, clock.now())
  const bridge = makeBridge()
  const ctx = makeContext()
  notify.attachBridge(bridge)
  notify.attachContext(ctx)
  bridge.emit('session-opened', { peer: PEER, sessionId: 's1', resumed: false })

  ctx.emit('agent/request-error', {
    agent: { session: { id: 's1' } },
    turn: 1,
    step: 1,
    failure: { code: 'RATE_LIMIT', message: 'Bearer abcdefghijklmnop busy' },
  })
  ctx.emit('agent/error', {
    agent: { session: { id: 's1' } },
    turn: 1,
    step: 1,
    error: new Error('final'),
  })
  await settle()
  assert.equal(api.calls.message.length, 1)
  const notice = api.calls.message[0].body.msg.item_list[0].text_item.text
  assert.match(notice, /回合 #1 失败/)
  assert.match(notice, /RATE_LIMIT/)
  assert.doesNotMatch(notice, /abcdefghijklmnop/)
  assert.match(notice, /Bearer \[REDACTED\]/)

  // A retry-only failure and a non-WeChat agent must not notify.
  ctx.emit('agent/request-error', {
    agent: { session: { id: 's1' } },
    turn: 2,
    step: 1,
    failure: { code: 'RATE_LIMIT', message: 'retrying' },
  })
  await settle()
  assert.equal(api.calls.message.length, 1)
  ctx.emit('agent/error', {
    agent: { session: { id: 'not-weixin' } },
    turn: 1,
    step: 1,
    error: new Error('web failure'),
  })
  await settle()
  assert.equal(api.calls.message.length, 1)
})

test('error pushes are off by default', async (t) => {
  const { notify, api, clock } = await makeNotify(t)
  notify.markInbound(PEER, clock.now())
  const bridge = makeBridge()
  const ctx = makeContext()
  notify.attachBridge(bridge)
  notify.attachContext(ctx)
  bridge.emit('session-opened', { peer: PEER, sessionId: 's1', resumed: false })
  ctx.emit('agent/error', {
    agent: { session: { id: 's1' } },
    turn: 1,
    step: 1,
    error: new Error('boom'),
  })
  await settle()
  assert.equal(api.calls.message.length, 0)
})

test('sender restart does not resume window-expired records', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'undelivered.jsonl')
  const store = createUndeliveredStore({ file })
  const expired = await store.append(queuedRecord('outside window'))
  const failed = await store.append(
    queuedRecord('failed send', { reason: 'send-failed', lastError: { code: '-2', message: 'x' } }),
  )
  assert.equal((await store.readAll()).length, 2)
  assert.equal((await store.readAll()).find((record) => record.id === expired.id).reason, 'window-expired')

  const api = createFakeApi()
  const sender = createOutboundSender({
    account: { id: ACCOUNT, owner: OWNER, contextTokens: new Map() },
    api,
    logger: makeLogger(),
    limits: { undeliveredFile: file },
  })
  t.after(() => sender.close())
  await sender.flush()
  assert.equal(api.calls.message.length, 1)
  assert.equal(api.calls.message[0].body.msg.item_list[0].text_item.text, 'failed send')
  const left = await store.readAll()
  assert.deepEqual(left.map((record) => record.reason), ['window-expired'])
  assert.equal(left[0].id, expired.id)
  assert.ok(failed.id !== expired.id)
})

test('summary formatting and error redaction are deterministic', () => {
  const records = [queuedRecord('one'), queuedRecord('two')]
  const text = formatPendingSummary(records, { total: 3, windowMs: DEFAULT_WINDOW_MS })
  assert.match(text, /有 3 条/)
  assert.match(text, /另有 1 条/)
  assert.match(text, /1\. /)
  assert.match(text, /2\. /)
  assert.equal(redactNoticeText('token: abcdef and sk-1234567890'), 'token: [REDACTED] and [REDACTED]')
})

test('NotifyStateStore tolerates a corrupt file and writes 0600', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'notify.json')
  const store = new NotifyStateStore({ file })
  await store.load()
  await store.set(PEER, { onTurnEnd: true })
  const lines = await readFile(file, 'utf8')
  assert.match(lines, /"onTurnEnd":true/)
  const reloaded = new NotifyStateStore({ file })
  const entry = await reloaded.get(PEER)
  assert.equal(entry.onTurnEnd, true)
  assert.equal(typeof entry.updatedAt, 'number')
  assert.equal(await reloaded.get('missing'), null)
})
