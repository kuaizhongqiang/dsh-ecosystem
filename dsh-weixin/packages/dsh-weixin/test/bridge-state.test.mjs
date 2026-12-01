import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PeerStateStore, STATE_VERSION, defaultStateFile, resolveDshHome } from '../src/bridge/state.mjs'
import { makeTempDir, removeTempDir } from './bridge-helpers.mjs'

const posix = process.platform !== 'win32'

test('default paths follow $DSH_HOME', () => {
  assert.equal(defaultStateFile('/tmp/dsh-home'), '/tmp/dsh-home/weixin/state.json')
  assert.equal(resolveDshHome('/tmp/x'), '/tmp/x')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = '/tmp/env-home'
  try {
    assert.equal(resolveDshHome(), '/tmp/env-home')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('state round-trips mapping fields only and writes 0600', async (t) => {
  const dir = await makeTempDir()
  t.after(() => removeTempDir(dir))
  const file = join(dir, 'weixin', 'state.json')
  const store = new PeerStateStore({ file })
  await store.set('acct:peer', {
    sessionId: 'wx-1',
    generation: 2,
    presetId: 'standard',
    cwd: join(dir, 'workspace'),
    model: 'deepseek-chat',
    createdAt: 10,
    lastActiveAt: 20,
    turns: 3,
    title: 't',
    // Fields below must never reach disk.
    text: 'secret message body',
    items: [{ path: '/tmp/attachment' }],
    botToken: 'should-not-persist',
  })
  await store.flush()

  const raw = await readFile(file, 'utf8')
  assert.equal(raw.includes('secret message body'), false)
  assert.equal(raw.includes('should-not-persist'), false)
  assert.equal(raw.includes('/tmp/attachment'), false)
  const parsed = JSON.parse(raw)
  assert.equal(parsed.version, STATE_VERSION)
  assert.deepEqual(parsed.peers['acct:peer'], {
    sessionId: 'wx-1',
    generation: 2,
    presetId: 'standard',
    cwd: join(dir, 'workspace'),
    model: 'deepseek-chat',
    createdAt: 10,
    lastActiveAt: 20,
    turns: 3,
    title: 't',
  })
  if (posix) {
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal((await stat(join(dir, 'weixin'))).mode & 0o777, 0o700)
  }

  const reopened = new PeerStateStore({ file })
  assert.deepEqual(await reopened.get('acct:peer'), parsed.peers['acct:peer'])
})

test('a missing entry and delete are no-ops', async (t) => {
  const dir = await makeTempDir()
  t.after(() => removeTempDir(dir))
  const store = new PeerStateStore({ file: join(dir, 'state.json') })
  assert.equal(await store.get('missing'), null)
  assert.equal(await store.delete('missing'), false)
  await store.set('a:b', { sessionId: 'wx-a' })
  assert.equal(await store.delete('a:b'), true)
  assert.equal(await store.get('a:b'), null)
})

test('corrupt or unreadable state starts empty and warns', async (t) => {
  const dir = await makeTempDir()
  t.after(() => removeTempDir(dir))
  const file = join(dir, 'state.json')
  await writeFile(file, '{not json')
  const lines = []
  const store = new PeerStateStore({
    file,
    log: (level, message) => lines.push({ level, message }),
  })
  assert.deepEqual(await store.entries(), [])
  assert.equal(lines.some((line) => line.message.includes('corrupt')), true)
})

test('entries that cannot yield a session id are dropped', async (t) => {
  const dir = await makeTempDir()
  t.after(() => removeTempDir(dir))
  const file = join(dir, 'state.json')
  await writeFile(file, JSON.stringify({
    version: 1,
    peers: {
      'a:b': { sessionId: 'wx-a', presetId: 'standard' },
      bad: { presetId: 'standard' },
      nulled: null,
    },
  }))
  const store = new PeerStateStore({ file })
  assert.deepEqual((await store.entries()).map(([key]) => key), ['a:b'])
  assert.equal((await store.get('a:b'))?.sessionId, 'wx-a')
})

test('invalid set throws without changing the snapshot', async (t) => {
  const dir = await makeTempDir()
  t.after(() => removeTempDir(dir))
  const store = new PeerStateStore({ file: join(dir, 'state.json') })
  await assert.rejects(() => store.set('a:b', { presetId: 'x' }), /invalid state entry/)
  assert.deepEqual(await store.entries(), [])
})

test('a write failure is reported but does not reject the caller', async (t) => {
  const dir = await makeTempDir()
  t.after(() => removeTempDir(dir))
  const file = join(dir, 'state.json')
  const lines = []
  const store = new PeerStateStore({ file, log: (level, message) => lines.push({ level, message }) })
  await store.set('a:b', { sessionId: 'wx-a' })
  try {
    // Make the parent directory read-only so the atomic write fails.
    if (posix) await chmod(dir, 0o500)
    await store.set('a:c', { sessionId: 'wx-c' })
    await store.flush()
  } finally {
    if (posix) await chmod(dir, 0o700)
  }
  if (posix) {
    assert.equal(lines.some((line) => line.message.includes('persist failed')), true)
    assert.equal(await store.get('a:c') !== null, true)
  }
})
