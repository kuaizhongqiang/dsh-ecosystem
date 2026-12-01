import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { createUndeliveredStore } from '../src/outbound/index.mjs'
import {
  createFakeApi,
  makeSender,
  makeTempDir,
  settle,
  textBody,
  tick,
} from './outbound-helpers.mjs'

const PEER = 'peer@im.wechat'
const KEY = `acct-1:${PEER}`

function okResponse(index) {
  return { ret: 0, message_id: `message-${index}`, context_token: `context-${index}` }
}

test('sendText packages a sendmessage request with the documented fields', async (t) => {
  const { sender, api } = await makeSender(t)
  const result = await sender.sendText(PEER, 'hello')

  assert.equal(result.ok, true)
  assert.equal(result.segments, 1)
  assert.equal(result.delivered, 1)
  assert.equal(result.queued, 0)
  assert.equal(result.messageIds.length, 1)

  assert.equal(api.calls.message.length, 1)
  const { account, body } = api.calls.message[0]
  assert.equal(account.id, 'acct-1')
  assert.equal(body.msg.from_user_id, '')
  assert.equal(body.msg.to_user_id, PEER)
  assert.equal(body.msg.message_type, 2)
  assert.equal(body.msg.message_state, 2)
  assert.equal(typeof body.msg.client_id, 'string')
  assert.ok(body.msg.client_id.length > 0)
  assert.deepEqual(body.msg.item_list, [textBody('hello')])
  assert.equal(body.base_info.channel_version, '2.4.10')
  assert.equal(sender.pending(), 0)
})

test('long text is split into <=2000-character sendmessage calls', async (t) => {
  const { sender, api } = await makeSender(t)
  const text = '中'.repeat(2001)
  const result = await sender.sendText(PEER, text)

  assert.equal(result.ok, true)
  assert.equal(result.segments, 2)
  assert.equal(api.calls.message.length, 2)
  assert.equal(api.calls.message[0].body.msg.item_list[0].text_item.text.length, 2000)
  assert.equal(api.calls.message[1].body.msg.item_list[0].text_item.text.length, 1)
  assert.notEqual(
    api.calls.message[0].body.msg.client_id,
    api.calls.message[1].body.msg.client_id,
    'each distinct message gets its own client_id',
  )
})

test('context_token is read from the account and updated from the response', async (t) => {
  const account = { contextTokens: new Map([[KEY, 'ctx-old']]) }
  const api = createFakeApi({
    messageHandler: (request, index) => ({
      ret: 0,
      message_id: `m-${index}`,
      context_token: `ctx-${index}`,
    }),
  })
  const { sender } = await makeSender(t, { account, api })

  await sender.sendText(PEER, 'one')
  assert.equal(api.calls.message[0].body.msg.context_token, 'ctx-old')
  await sender.sendText(PEER, 'two')
  assert.equal(api.calls.message[1].body.msg.context_token, 'ctx-1')
  assert.equal(account.contextTokens.get(KEY), 'ctx-2')
})

test('same-peer sends are serialized while different peers may overlap', async (t) => {
  const api = createFakeApi()
  let active = 0
  let maxActive = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  api.messageHandler = async (request, index) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    if (index === 1) await gate
    active -= 1
    return okResponse(index)
  }
  const { sender } = await makeSender(t, { api })

  const first = sender.sendText(PEER, 'one')
  const second = sender.sendText(PEER, 'two')
  await tick()
  assert.equal(api.calls.message.length, 1, 'same-peer second send must wait')
  assert.equal(sender.pending(), 2)

  release()
  await Promise.all([first, second])
  assert.equal(api.calls.message.length, 2)
  assert.equal(maxActive, 1)

  let releaseB
  const gateB = new Promise((resolve) => {
    releaseB = resolve
  })
  api.messageHandler = async (request, index) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await gateB
    active -= 1
    return okResponse(index)
  }
  const third = sender.sendText('a@im.wechat', 'three')
  const fourth = sender.sendText('b@im.wechat', 'four')
  await tick()
  assert.equal(api.calls.message.length, 4, 'different peers may overlap')
  releaseB()
  await Promise.all([third, fourth])
  assert.equal(maxActive, 2)
})

test('flush waits for in-flight sends and pending() drops to zero', async (t) => {
  const api = createFakeApi()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  api.messageHandler = async (request, index) => {
    await gate
    return okResponse(index)
  }
  const { sender } = await makeSender(t, { api })

  const send = sender.sendText(PEER, 'one')
  await tick()
  let flushed = false
  const flushing = sender.flush().then(() => {
    flushed = true
  })
  await tick()
  assert.equal(flushed, false)
  assert.ok(sender.pending() > 0)
  release()
  await send
  await flushing
  assert.equal(flushed, true)
  assert.equal(sender.pending(), 0)
})

test('transient failures retry twice with exponential backoff', async (t) => {
  const api = createFakeApi()
  let failures = 2
  api.messageHandler = (request, index) => {
    if (failures > 0) {
      failures -= 1
      throw Object.assign(new Error('temporary failure'), { code: '-2' })
    }
    return okResponse(index)
  }
  const { sender, clock, logger } = await makeSender(t, { api })

  const resultPromise = sender.sendText(PEER, 'hello')
  await tick()
  assert.equal(api.calls.message.length, 1)
  await clock.advance(1000)
  await tick()
  assert.equal(api.calls.message.length, 2)
  await clock.advance(2000)
  await tick()
  const result = await resultPromise

  assert.equal(result.ok, true)
  assert.equal(api.calls.message.length, 3)
  assert.equal(
    new Set(api.calls.message.map((call) => call.body.msg.client_id)).size,
    1,
    'retries of one message keep the same client_id for idempotency',
  )
  assert.ok(logger.lines.some((line) => line.message.includes('retrying')))
})

test('-14 does not retry, is persisted, and pauses later sends', async (t) => {
  const api = createFakeApi({
    messageHandler: () => ({ ret: -14, errmsg: 'token stale' }),
  })
  const { sender } = await makeSender(t, { api })
  const failed = []
  const stale = []
  sender.on('send-failed', (payload) => failed.push(payload))
  sender.on('stale-token', (payload) => stale.push(payload))

  const first = await sender.sendText(PEER, 'one')
  assert.equal(first.ok, false)
  assert.equal(first.queued, 1)
  assert.equal(api.calls.message.length, 1, '-14 must not be retried')
  assert.equal(sender.staleToken, true)
  assert.equal(stale.length, 1)
  assert.equal(failed[0].reason, 'stale-token')

  const second = await sender.sendText(PEER, 'two')
  assert.equal(second.ok, false)
  assert.equal(api.calls.message.length, 1, 'stale account short-circuits further sends')
  const records = await sender.undelivered()
  assert.equal(records.length, 2)
  assert.deepEqual(
    records.map((record) => record.reason),
    ['stale-token', 'stale-token'],
  )

  api.messageHandler = (request, index) => okResponse(index)
  sender.clearStaleToken()
  assert.equal((await sender.sendText(PEER, 'three')).ok, true)
  assert.equal(api.calls.message.length, 2)
})

test('exhausted retries are written to undelivered.jsonl and emit send-failed', async (t) => {
  const api = createFakeApi({
    messageHandler: () => {
      throw Object.assign(new Error('still failing'), { code: '-2' })
    },
  })
  const dir = await makeTempDir(t)
  const { sender, clock } = await makeSender(t, { api, dir })
  const failed = []
  sender.on('send-failed', (payload) => failed.push(payload))

  const resultPromise = sender.sendText(PEER, 'hello')
  await tick()
  await clock.advance(1000)
  await tick()
  await clock.advance(2000)
  await tick()
  const result = await resultPromise

  assert.equal(result.ok, false)
  assert.equal(result.queued, 1)
  assert.equal(api.calls.message.length, 3)
  assert.equal(failed.length, 1)
  assert.equal(failed[0].attempts, 3)
  assert.equal(failed[0].queued, true)
  const records = await sender.undelivered()
  assert.equal(records.length, 1)
  assert.equal(records[0].reason, 'send-failed')
  assert.equal(records[0].attempts, 3)
  assert.deepEqual(records[0].items, [textBody('hello')])
})

test('sendMedia wraps an already-uploaded item without splitting or re-uploading', async (t) => {
  const { sender, api } = await makeSender(t)
  const item = {
    type: 2,
    image_item: {
      media: { encrypt_query_param: 'param', aes_key: 'a2V5', encrypt_type: 1 },
      mid_size: 64,
    },
  }
  const result = await sender.sendMedia(PEER, item)

  assert.equal(result.ok, true)
  assert.equal(result.segments, 1)
  assert.deepEqual(api.calls.message[0].body.msg.item_list, [item])
  await assert.rejects(() => sender.sendMedia(PEER, { type: 1.5 }), TypeError)
})

test('default recipient falls back to account.owner', async (t) => {
  const { sender, api } = await makeSender(t)
  await sender.sendText(undefined, 'hello')
  assert.equal(api.calls.message[0].body.msg.to_user_id, 'owner@im.wechat')
})

test('streaming: placeholder after 4s, typing keepalive, and typing cancel on idle', async (t) => {
  const { sender, api, clock } = await makeSender(t)
  await sender.handleEvent('turn-start', { peer: PEER, runId: 'run-1' })
  await tick()
  assert.deepEqual(
    api.calls.typing.map((call) => call.status),
    [1],
  )

  await clock.advance(4000)
  await tick()
  await sender.flush()
  assert.equal(api.calls.message.length, 1)
  assert.equal(api.calls.message[0].body.msg.item_list[0].text_item.text, '⏳ 思考中…')
  assert.equal(api.calls.message[0].body.msg.run_id, 'run-1')

  await clock.advance(6000)
  await tick()
  assert.equal(api.calls.typing.filter((call) => call.status === 1).length, 2)

  await sender.handleEvent('turn-idle', { peer: PEER })
  await tick()
  assert.equal(api.calls.typing.at(-1).status, 2)
})

test('streaming: a delta before 4s cancels the placeholder and flushes on sentence end', async (t) => {
  const { sender, api, clock } = await makeSender(t)
  await sender.handleEvent('turn-start', { peer: PEER, runId: 'run-1' })
  await clock.advance(1000)
  sender.handleEvent('assistant-delta', { peer: PEER, runId: 'run-1', text: '你好。' })
  await settle(sender)

  assert.equal(api.calls.message.length, 1)
  assert.equal(api.calls.message[0].body.msg.item_list[0].text_item.text, '你好。')

  await clock.advance(5000)
  await sender.flush()
  assert.equal(api.calls.message.length, 1, 'placeholder must not be sent after text')
  await sender.handleEvent('turn-idle', { peer: PEER })
})

test('streaming: 2.5s without a delta flushes the accumulated text', async (t) => {
  const { sender, api, clock } = await makeSender(t)
  await sender.handleEvent('turn-start', { peer: PEER, runId: 'run-1' })
  sender.handleEvent('assistant-delta', { peer: PEER, runId: 'run-1', text: 'partial' })
  await tick()
  assert.equal(api.calls.message.length, 0, 'no sentence end and under 200 chars yet')

  await clock.advance(2500)
  await tick()
  await sender.flush()
  assert.equal(api.calls.message.length, 1)
  assert.equal(api.calls.message[0].body.msg.item_list[0].text_item.text, 'partial')
  await sender.handleEvent('turn-idle', { peer: PEER })
})

test('streaming: 200 characters flush immediately', async (t) => {
  const { sender, api } = await makeSender(t)
  await sender.handleEvent('turn-start', { peer: PEER, runId: 'run-1' })
  sender.handleEvent('assistant-delta', {
    peer: PEER,
    runId: 'run-1',
    text: 'a'.repeat(200),
  })
  await settle(sender)
  assert.equal(api.calls.message.length, 1)
  await sender.handleEvent('turn-idle', { peer: PEER })
})

test('streaming: at most 4 segments per turn; the remainder merges into the last', async (t) => {
  const { sender, api } = await makeSender(t)
  await sender.handleEvent('turn-start', { peer: PEER, runId: 'run-1' })
  for (let i = 0; i < 5; i += 1) {
    sender.handleEvent('assistant-delta', {
      peer: PEER,
      runId: 'run-1',
      text: `${i}。`,
    })
    await settle(sender)
  }
  await sender.handleEvent('turn-idle', { peer: PEER })
  await settle(sender)

  assert.equal(api.calls.message.length, 4)
  assert.equal(
    api.calls.message.at(-1).body.msg.item_list[0].text_item.text,
    '3。4。',
  )
})

test('tool progress sends type 11/12 and tool-overflow sends the merged text', async (t) => {
  const { sender, api } = await makeSender(t)
  await sender.handleEvent('turn-start', { peer: PEER, runId: 'run-1' })

  await sender.handleEvent('tool-progress', {
    peer: PEER,
    runId: 'run-1',
    phase: 'start',
    callId: 'call-1',
    toolName: 'bash',
  })
  await sender.handleEvent('tool-progress', {
    peer: PEER,
    runId: 'run-1',
    phase: 'end',
    callId: 'call-1',
    toolName: 'bash',
    status: 'completed',
  })
  await sender.handleEvent('tool-overflow', {
    peer: PEER,
    runId: 'run-1',
    text: '仍在执行…',
  })
  await settle(sender)

  const items = api.calls.message.map((call) => call.body.msg.item_list[0])
  assert.equal(items[0].type, 11)
  assert.deepEqual(items[0].tool_call_start_item, {
    tool_name: 'bash',
    tool_call_id: 'call-1',
  })
  assert.equal(items[0].is_completed, false)
  assert.equal(items[1].type, 12)
  assert.deepEqual(items[1].tool_call_result_item, {
    tool_name: 'bash',
    tool_call_id: 'call-1',
    status: 'completed',
  })
  assert.equal(items[1].is_completed, true)
  assert.deepEqual(items[2], textBody('仍在执行…'))
  assert.equal(api.calls.message[2].body.msg.run_id, 'run-1')
  await sender.handleEvent('turn-idle', { peer: PEER })
})

test('attachBridge wires turn-start/delta/tool/idle events and can detach', async (t) => {
  const { sender, api } = await makeSender(t)
  const handlers = new Map()
  const bridge = {
    on(name, handler) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
  }
  const detach = sender.attachBridge(bridge)
  assert.deepEqual(
    [...handlers.keys()].sort(),
    ['assistant-delta', 'tool-overflow', 'tool-progress', 'turn-end', 'turn-idle', 'turn-start'],
  )

  handlers.get('turn-start')({ peer: PEER, runId: 'run-9' })
  handlers.get('assistant-delta')({ peer: PEER, runId: 'run-9', text: 'hi。' })
  await settle(sender)
  assert.equal(api.calls.message.length, 1)
  assert.equal(api.calls.message[0].body.msg.run_id, 'run-9')

  await handlers.get('turn-idle')({ peer: PEER })
  detach()
  assert.equal(handlers.size, 0)
})

test('restart resumes this account undelivered records and removes them on success', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'undelivered.jsonl')
  const store = createUndeliveredStore({ file })
  const saved = await store.append({
    accountId: 'acct-1',
    peer: KEY,
    toUserId: PEER,
    items: [textBody('from before restart')],
    contextToken: 'ctx-before',
    clientId: 'client-before',
    reason: 'send-failed',
    attempts: 3,
  })

  const api = createFakeApi()
  const { sender } = await makeSender(t, { api, dir })
  await sender.flush()

  assert.equal(api.calls.message.length, 1)
  assert.equal(api.calls.message[0].body.msg.item_list[0].text_item.text, 'from before restart')
  assert.equal(api.calls.message[0].body.msg.context_token, 'ctx-before')
  assert.equal(api.calls.message[0].body.msg.client_id, 'client-before')
  assert.deepEqual(await store.readAll(), [])
  assert.ok(saved.id)
})

test('restart keeps records whose resume fails, without duplicating them', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'undelivered.jsonl')
  const store = createUndeliveredStore({ file })
  await store.append({
    accountId: 'acct-1',
    peer: KEY,
    toUserId: PEER,
    items: [textBody('still failing')],
    reason: 'send-failed',
    attempts: 1,
  })

  const api = createFakeApi({
    messageHandler: () => {
      throw new Error('offline')
    },
  })
  const { sender } = await makeSender(t, {
    api,
    dir,
    limits: { retry: { retries: 0 } },
  })
  await sender.flush()

  assert.equal(api.calls.message.length, 1)
  const records = await store.readAll()
  assert.equal(records.length, 1)
  assert.equal(records[0].items[0].text_item.text, 'still failing')
})

test('account-wide rate limit queues the 6th message until the window opens', async (t) => {
  const { sender, api, clock } = await makeSender(t, {
    limits: { rate: { count: 2, windowMs: 100, minIntervalMs: 10 } },
  })
  const one = sender.sendText(PEER, 'one')
  const two = sender.sendText(PEER, 'two')
  const three = sender.sendText(PEER, 'three')
  await tick()
  assert.equal(api.calls.message.length, 2)
  await clock.advance(100)
  await Promise.all([one, two, three])
  assert.equal(api.calls.message.length, 3)
})

test('close clears typing/timers', async (t) => {
  const { sender, clock } = await makeSender(t)
  await sender.handleEvent('turn-start', { peer: PEER, runId: 'run-1' })
  assert.ok(clock.pendingTimers > 0)
  sender.close()
  assert.equal(clock.pendingTimers, 0)
  assert.equal(sender.closed, true)
})
