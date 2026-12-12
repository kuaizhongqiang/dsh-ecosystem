import test from 'node:test'
import assert from 'node:assert/strict'

import { createHarmonyTools, TOOL_NAMES, registerHarmonyTools } from '../src/tools.mjs'

function fakeStatus(view) {
  return async () => view
}

test('exactly two tools are exported, in a stable order', () => {
  assert.deepEqual([...TOOL_NAMES], ['harmony_status', 'harmony_devices'])
})

test('unbound status exposes only empty prefixes', async () => {
  const tools = createHarmonyTools({
    status: fakeStatus({
      bound: false,
      status: 'waiting',
      slotIdPrefix: '',
      deviceKeyPrefix: '',
      devicePubKeyPrefix: '',
      name: '',
      sessionId: '',
      updatedAt: null,
    }),
  })
  const status = tools.find((tool) => tool.name === 'harmony_status')
  const value = await status.execute({})
  assert.equal(value.enabled, true)
  assert.equal(value.bound, false)
  assert.equal(value.status, 'waiting')
  assert.equal(value.slotIdPrefix, '')
  assert.match(status.output.render({}, value)[0].text, /未绑定/)
})

test('bound status renders the device without full keys', async () => {
  const tools = createHarmonyTools({
    enabled: true,
    status: fakeStatus({
      bound: true,
      status: 'bound',
      slotIdPrefix: 'slot-abc',
      deviceKeyPrefix: 'device12',
      devicePubKeyPrefix: 'MFkwEwYHKoZI',
      name: 'nova',
      sessionId: 'session-1',
      updatedAt: 1_700_000_000_000,
      replacedDeviceKeyPrefix: 'oldkey12',
    }),
  })
  const status = tools.find((tool) => tool.name === 'harmony_status')
  const value = await status.execute({})
  assert.equal(value.bound, true)
  assert.equal(value.deviceKeyPrefix, 'device12')
  assert.equal(value.replacedDeviceKeyPrefix, 'oldkey12')
  const text = status.output.render({}, value)[0].text
  assert.match(text, /nova/)
  assert.match(text, /session-1/)
})

test('devices lists zero or one entry', async () => {
  const unbound = createHarmonyTools({
    status: fakeStatus({ bound: false, status: 'waiting' }),
  }).find((tool) => tool.name === 'harmony_devices')
  assert.deepEqual(await unbound.execute({}), { count: 0, devices: [] })

  const bound = createHarmonyTools({
    status: fakeStatus({
      bound: true,
      status: 'bound',
      slotIdPrefix: 'slot-abc',
      deviceKeyPrefix: 'device12',
      devicePubKeyPrefix: 'MFkw',
      name: 'nova',
      sessionId: 'session-1',
      updatedAt: 1,
    }),
  }).find((tool) => tool.name === 'harmony_devices')
  const value = await bound.execute({})
  assert.equal(value.count, 1)
  assert.equal(value.devices[0].deviceKeyPrefix, 'device12')
  assert.equal('devicePubKey' in value.devices[0], false)
})

test('registerHarmonyTools registers both tools and disposes them', () => {
  const registered = []
  const disposed = []
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition.name)
        return () => disposed.push(definition.name)
      },
    },
  }
  const dispose = registerHarmonyTools(ctx, {
    status: fakeStatus({ bound: false, status: 'waiting' }),
  })
  assert.deepEqual(registered, ['harmony_status', 'harmony_devices'])
  dispose()
  assert.deepEqual(disposed, ['harmony_status', 'harmony_devices'])
})

test('a missing tools service is a programming error, not a silent no-op', () => {
  assert.throws(() => registerHarmonyTools({}, { status: fakeStatus({}) }), /ctx.tools.register/)
})
