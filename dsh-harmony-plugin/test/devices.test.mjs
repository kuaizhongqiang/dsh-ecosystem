import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'

import { createDeviceStore, deviceKeyOf } from '../src/devices.mjs'
import { harmonyFile } from '../src/paths.mjs'
import { makeDshHome } from './helpers.mjs'

test('deviceKeyOf is a stable sha256 hex digest of slot + device', () => {
  const a = deviceKeyOf('slot', 'device')
  const b = deviceKeyOf('slot', 'device')
  const c = deviceKeyOf('slot', 'other')
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.match(a, /^[0-9a-f]{64}$/)
})

test('an empty store reports waiting with empty prefixes', async () => {
  const home = await makeDshHome()
  try {
    const store = createDeviceStore({ dshHome: home.dir })
    const view = await store.redacted()
    assert.deepEqual(view, {
      bound: false,
      status: 'waiting',
      slotIdPrefix: '',
      deviceKeyPrefix: '',
      devicePubKeyPrefix: '',
      name: '',
      sessionId: '',
      updatedAt: null,
    })
  } finally {
    await home.cleanup()
  }
})

test('binding.json is written atomically with mode 0600', async () => {
  const home = await makeDshHome()
  try {
    const store = createDeviceStore({ dshHome: home.dir })
    await store.saveBinding({
      version: 1,
      slotId: 'slot-1',
      deviceKey: 'k'.repeat(64),
      devicePubKey: 'pub',
      name: 'nova',
      sessionId: 'session-1',
      status: 'bound',
      boundAt: 1,
    })
    const file = harmonyFile(home.dir, 'binding')
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw)
    assert.equal(parsed.slotId, 'slot-1')
    assert.equal(parsed.name, 'nova')
    // No credential material is ever persisted here.
    assert.equal(Object.keys(parsed).some((key) => /token|cookie|qr/i.test(key)), false)
    if (process.platform !== 'win32') {
      const info = await stat(file)
      assert.equal(info.mode & 0o777, 0o600)
      const dirInfo = await stat(home.dir + '/harmony')
      assert.equal(dirInfo.mode & 0o777, 0o700)
    }
  } finally {
    await home.cleanup()
  }
})

test('a reload sees writes from another process boundary', async () => {
  const home = await makeDshHome()
  try {
    const writer = createDeviceStore({ dshHome: home.dir })
    await writer.savePairState({
      version: 3,
      slotId: 'slot-abcdef012345',
      pluginPubKey: 'plugin-key',
      usedNonces: [],
      status: 'waiting',
      createdAt: 1,
    })
    const reader = createDeviceStore({ dshHome: home.dir })
    await reader.load()
    const view = await reader.redacted()
    assert.equal(view.slotIdPrefix, 'slot-abc')
    assert.equal(view.status, 'waiting')
  } finally {
    await home.cleanup()
  }
})

test('unknown or malformed state files fall back to waiting', async () => {
  const home = await makeDshHome()
  try {
    const writer = createDeviceStore({ dshHome: home.dir })
    await writer.savePairState({ version: 3, slotId: 's', status: 'nonsense', createdAt: 1 })
    await writer.saveBinding({ slotId: '' })
    const reader = createDeviceStore({ dshHome: home.dir })
    await reader.load()
    const view = await reader.redacted()
    assert.equal(view.status, 'waiting')
    assert.equal(view.bound, false)
  } finally {
    await home.cleanup()
  }
})

test('clearBinding removes binding.json but keeps pair-state', async () => {
  const home = await makeDshHome()
  try {
    const store = createDeviceStore({ dshHome: home.dir })
    await store.savePairState({ version: 3, slotId: 'slot', pluginPubKey: 'k', status: 'bound', createdAt: 1 })
    await store.saveBinding({
      version: 1,
      slotId: 'slot',
      deviceKey: 'k'.repeat(64),
      devicePubKey: 'pub',
      status: 'bound',
      boundAt: 1,
    })
    assert.equal(await store.clearBinding(), true)
    store.invalidate()
    await store.load()
    assert.equal(store.getBinding(), null)
    assert.ok(store.getPairState() !== null)
    assert.equal((await store.redacted()).bound, false)
  } finally {
    await home.cleanup()
  }
})
