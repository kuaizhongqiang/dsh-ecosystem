import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import {
  InboundDeliveryError,
  createDedupeStore,
  processUpdates,
} from '../src/inbound/index.mjs'
import {
  makeCursor,
  makeLogger,
  makeMessage,
  makeTempHome,
  fixtureFetch,
  readFixtureJson,
} from './helpers.mjs'

const ACCOUNT = 'acct-1'

async function fixtureResponse() {
  return readFixtureJson('fixture-updates.json')
}

test('processUpdates delivers every message then commits the cursor once', async (t) => {
  const dshHome = await makeTempHome(t)
  const response = await fixtureResponse()
  const cursor = makeCursor()
  const delivered = []

  const stats = await processUpdates(response, {
    accountId: ACCOUNT,
    dshHome,
    dedupe: createDedupeStore(),
    cursor,
    fetch: fixtureFetch,
    transcodeVoice: async () => null,
    onMessage: async (message) => {
      delivered.push(message)
    },
  })

  assert.equal(stats.received, 2)
  assert.equal(stats.delivered, 2)
  assert.equal(stats.duplicates, 0)
  assert.equal(stats.ignored, 0)
  assert.equal(stats.cursorCommitted, true)
  assert.deepEqual(cursor.committed, ['cursor-fixture-1'])
  assert.deepEqual(
    delivered.map((message) => message.id),
    ['fixture-msg-0001', 'fixture-msg-0002'],
  )
  assert.equal(delivered[0].attachments.length, 3)
  assert.equal(delivered[1].attachments[0].transcoded, false)
})

test('replaying the same response is deduped, even across a store reload', async (t) => {
  const dshHome = await makeTempHome(t)
  const seenFile = join(dshHome, 'weixin', 'inbound', 'seen-acct-1.json')
  const response = await fixtureResponse()
  const cursor = makeCursor()
  const delivered = []
  const deps = {
    accountId: ACCOUNT,
    dshHome,
    cursor,
    fetch: fixtureFetch,
    transcodeVoice: async () => null,
    onMessage: async (message) => delivered.push(message.id),
  }

  const first = await processUpdates(response, { ...deps, dedupe: createDedupeStore({ file: seenFile }) })
  assert.equal(first.delivered, 2)

  const reloadedStore = createDedupeStore({ file: seenFile })
  const second = await processUpdates(response, { ...deps, dedupe: reloadedStore })
  assert.equal(second.received, 2)
  assert.equal(second.delivered, 0)
  assert.equal(second.duplicates, 2)
  assert.deepEqual(delivered, ['fixture-msg-0001', 'fixture-msg-0002'])
  assert.deepEqual(cursor.committed, ['cursor-fixture-1', 'cursor-fixture-1'])
  assert.equal((await stat(seenFile)).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(await readFile(seenFile, 'utf8')), {
    version: 1,
    ids: ['fixture-msg-0001', 'fixture-msg-0002'],
  })
})

test('a delivery failure does not advance the cursor and replays only the missing message', async () => {
  const messages = [makeMessage({ id: 'retry-1' }), makeMessage({ id: 'retry-2' })]
  const response = { ret: 0, msgs: messages, get_updates_buf: 'cursor-retry' }
  const dedupe = createDedupeStore()
  const cursor = makeCursor()
  const delivered = []
  let failSecond = true

  const run = () =>
    processUpdates(response, {
      accountId: ACCOUNT,
      dedupe,
      cursor,
      onMessage: async (message) => {
        if (message.id === 'retry-2' && failSecond) throw new Error('session bridge down')
        delivered.push(message.id)
      },
    })

  await assert.rejects(run(), (err) => {
    assert.equal(err instanceof InboundDeliveryError, true)
    assert.equal(err.messageId, 'retry-2')
    return true
  })
  assert.deepEqual(delivered, ['retry-1'])
  assert.deepEqual(cursor.committed, [])
  assert.equal(await dedupe.has('retry-1'), true)
  assert.equal(await dedupe.has('retry-2'), false)

  failSecond = false
  const stats = await run()
  assert.equal(stats.delivered, 1)
  assert.equal(stats.duplicates, 1)
  assert.deepEqual(delivered, ['retry-1', 'retry-2'])
  assert.deepEqual(cursor.committed, ['cursor-retry'])
})

test('API errors, bot messages and empty cursors follow the cursor contract', async () => {
  const cursor = makeCursor()
  let calls = 0
  const deps = {
    accountId: ACCOUNT,
    dedupe: createDedupeStore(),
    cursor,
    onMessage: async () => {
      calls += 1
    },
  }

  const apiError = await processUpdates({ ret: -14, errmsg: 'stale token' }, deps)
  assert.equal(apiError.skipped, 'ret')
  assert.equal(apiError.cursorCommitted, false)
  assert.equal(calls, 0)
  assert.deepEqual(cursor.committed, [])

  const botOnly = await processUpdates(
    {
      ret: 0,
      get_updates_buf: 'cursor-bot',
      msgs: [makeMessage({ id: 'bot-echo', messageType: 2 })],
    },
    deps,
  )
  assert.equal(botOnly.ignored, 1)
  assert.equal(botOnly.delivered, 0)
  assert.deepEqual(cursor.committed, ['cursor-bot'])

  const noCursor = await processUpdates(
    {
      ret: 0,
      msgs: [makeMessage({ id: 'no-cursor' })],
    },
    deps,
  )
  assert.equal(noCursor.delivered, 1)
  assert.equal(noCursor.cursorCommitted, false)
  assert.deepEqual(cursor.committed, ['cursor-bot'])
})

test('media failures degrade without dropping the message', async (t) => {
  const dshHome = await makeTempHome(t)
  const response = await fixtureResponse()
  const cursor = makeCursor()
  const delivered = []

  const stats = await processUpdates(response, {
    accountId: ACCOUNT,
    dshHome,
    maxBytes: 32,
    dedupe: createDedupeStore(),
    cursor,
    fetch: fixtureFetch,
    transcodeVoice: async () => null,
    onMessage: async (message) => {
      delivered.push(message)
    },
  })

  assert.equal(stats.delivered, 2)
  assert.equal(delivered[0].attachments.length, 0)
  assert.equal(delivered[0].mediaErrors.length, 3)
  assert.equal(
    delivered[0].mediaErrors.every((item) => item.error === 'MEDIA_TOO_LARGE'),
    true,
  )
  assert.equal(delivered[0].body.includes('[图片]'), true)
  assert.equal(delivered[0].body.includes('五个 item 的夹具消息'), true)
  assert.equal(delivered[1].mediaErrors[0].error, 'MEDIA_TOO_LARGE')
  assert.deepEqual(cursor.committed, ['cursor-fixture-1'])
})

test('dedupe store is bounded and survives a corrupt file', async (t) => {
  const dshHome = await makeTempHome(t)
  const file = join(dshHome, 'weixin', 'inbound', 'seen.json')
  const store = createDedupeStore({ file, maxEntries: 2 })
  await store.remember('a')
  await store.remember('b')
  await store.remember('c')
  assert.equal(await store.size(), 2)
  assert.equal(await store.has('a'), false)
  assert.equal(await store.has('b'), true)
  assert.equal(await store.has('c'), true)

  await writeFile(file, '{not json', 'utf8')
  const logger = makeLogger()
  const recovered = createDedupeStore({ file, maxEntries: 2, log: logger.log })
  assert.equal(await recovered.size(), 0)
  assert.equal(logger.lines.some((line) => line.message.includes('corrupt')), true)
  await recovered.remember('d')
  assert.equal(await recovered.has('d'), true)
})

test('missing message ids are delivered but not deduped', async () => {
  const cursor = makeCursor()
  const delivered = []
  const response = {
    ret: 0,
    get_updates_buf: 'cursor-no-id',
    msgs: [
      { message_type: 1, item_list: [{ type: 1, text_item: { text: 'no id' } }] },
      { message_type: 1, item_list: [{ type: 1, text_item: { text: 'no id' } }] },
    ],
  }
  const stats = await processUpdates(response, {
    accountId: ACCOUNT,
    dedupe: createDedupeStore(),
    cursor,
    onMessage: async (message) => delivered.push(message.body),
  })
  assert.equal(stats.delivered, 2)
  assert.equal(stats.duplicates, 0)
  assert.deepEqual(delivered, ['no id', 'no id'])
  assert.deepEqual(cursor.committed, ['cursor-no-id'])
})
