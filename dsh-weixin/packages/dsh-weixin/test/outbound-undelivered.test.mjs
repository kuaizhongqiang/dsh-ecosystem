import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import {
  UndeliveredStore,
  createUndeliveredStore,
  defaultUndeliveredFile,
} from '../src/outbound/index.mjs'
import { makeLogger, makeTempDir, textBody } from './outbound-helpers.mjs'

function record(overrides = {}) {
  return {
    id: `record-${Math.random().toString(36).slice(2)}`,
    accountId: 'acct-1',
    peer: 'acct-1:peer@im.wechat',
    toUserId: 'peer@im.wechat',
    items: [textBody('hello')],
    contextToken: 'ctx-1',
    reason: 'send-failed',
    attempts: 3,
    createdAt: 1,
    lastError: { code: '-2', message: 'boom' },
    ...overrides,
  }
}

test('append writes one JSONL line with 0600/0700 permissions', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'logs', 'undelivered.jsonl')
  const store = createUndeliveredStore({ file })
  const saved = await store.append(record())
  assert.equal(typeof saved.id, 'string')
  assert.equal(saved.accountId, 'acct-1')

  const raw = await readFile(file, 'utf8')
  const lines = raw.trim().split('\n')
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).peer, 'acct-1:peer@im.wechat')
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal((await stat(join(dir, 'logs'))).mode & 0o777, 0o700)
})

test('readAll skips corrupt lines and missing files', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'undelivered.jsonl')
  const logger = makeLogger()
  const store = new UndeliveredStore({ file, log: logger })

  assert.deepEqual(await store.readAll(), [])
  await writeFile(file, `${JSON.stringify(record())}\nnot-json\n${JSON.stringify(record())}\n`)
  const records = await store.readAll()
  assert.equal(records.length, 2)
  assert.ok(logger.lines.some((line) => line.message.includes('corrupt')))
})

test('remove rewrites the file atomically and keeps other records', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'undelivered.jsonl')
  const store = createUndeliveredStore({ file })
  const first = await store.append(record({ createdAt: 1 }))
  const second = await store.append(record({ createdAt: 2 }))
  assert.equal(await store.count(), 2)

  assert.equal(await store.remove(first.id), true)
  assert.equal(await store.remove('missing'), false)
  const left = await store.readAll()
  assert.deepEqual(
    left.map((item) => item.id),
    [second.id],
  )
})

test('maxRecords keeps the newest records on read', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'undelivered.jsonl')
  const store = createUndeliveredStore({ file, maxRecords: 2 })
  for (let i = 0; i < 4; i += 1) await store.append(record({ createdAt: i }))
  const records = await store.readAll()
  assert.deepEqual(
    records.map((item) => item.createdAt),
    [2, 3],
  )
})

test('invalid records are rejected instead of writing junk', async (t) => {
  const dir = await makeTempDir(t)
  const store = createUndeliveredStore({ file: join(dir, 'undelivered.jsonl') })
  await assert.rejects(() => store.append({ accountId: 'acct-1' }), TypeError)
  await assert.rejects(() => store.remove(''), TypeError)
})

test('default path follows DSH_HOME', () => {
  assert.equal(
    defaultUndeliveredFile('/tmp/dsh-home'),
    '/tmp/dsh-home/weixin/logs/undelivered.jsonl',
  )
})
