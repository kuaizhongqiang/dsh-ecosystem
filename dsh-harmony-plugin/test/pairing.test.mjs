import test from 'node:test'
import assert from 'node:assert/strict'

import { createDeviceStore } from '../src/devices.mjs'
import {
  PAIR_ERROR,
  buildQrUrl,
  createPairingService,
  decodeQrUrl,
  isDevicePublicKey,
  mintPairCode,
  normalizeBaseUrl,
  pairCodeMatches,
} from '../src/pairing.mjs'
import { bindPayload, makeDshHome, newDevicePublicKey, newNonce } from './helpers.mjs'

function makeService(dir) {
  const store = createDeviceStore({ dshHome: dir, now: () => 1_700_000_000_000 })
  const pairing = createPairingService({ store, now: () => 1_700_000_000_000 })
  return { store, pairing }
}

const BASE = 'https://dsh.example'
const TOKEN = 'launch-token-value'

test('startPair requires a public base url and a launch token', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    assert.deepEqual(await pairing.startPair({}), { ok: false, code: PAIR_ERROR.NO_PUBLIC_URL })
    assert.deepEqual(await pairing.startPair({ baseUrl: BASE }), {
      ok: false,
      code: PAIR_ERROR.NO_LAUNCH_TOKEN,
    })
    assert.equal((await pairing.status()).status, 'waiting')
  } finally {
    await home.cleanup()
  }
})

test('QR url carries the launch token in the query and the v3 ticket in the fragment', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    const started = await pairing.startPair({ baseUrl: `${BASE}/`, token: TOKEN, name: 'nova' })
    assert.equal(started.ok, true)
    assert.match(started.qrUrl, /^https:\/\/dsh\.example\/\?token=launch-token-value#dsh-harmony-v3=/)
    assert.equal(started.fragmentKey, 'dsh-harmony-v3')
    const ticket = decodeQrUrl(started.qrUrl)
    assert.equal(ticket.v, 3)
    assert.equal(ticket.slotId, started.slotId)
    assert.equal(ticket.name, 'nova')
    assert.ok(ticket.pluginPubKey.length > 40)
    assert.equal(isDevicePublicKey(ticket.pluginPubKey), true)
  } finally {
    await home.cleanup()
  }
})

test('each pair mints a new slot; only one slot is live', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    const first = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    const second = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    assert.notEqual(first.slotId, second.slotId)
    const view = await pairing.status()
    assert.equal(view.slotIdPrefix, second.slotId.slice(0, 8))
    assert.equal(view.bound, false)
  } finally {
    await home.cleanup()
  }
})

test('normalizeBaseUrl strips query/fragment/trailing slash and flags loopback', () => {
  assert.deepEqual(normalizeBaseUrl('https://dsh.example/ui/?x=1#y'), {
    baseUrl: 'https://dsh.example/ui',
    loopback: false,
  })
  assert.equal(normalizeBaseUrl('http://127.0.0.1:3080').loopback, true)
  assert.throws(() => normalizeBaseUrl('ftp://dsh.example'), /http/)
  assert.throws(() => normalizeBaseUrl('not a url'), /absolute/)
})

test('buildQrUrl refuses an empty token', () => {
  assert.throws(() => buildQrUrl({ baseUrl: BASE, token: '', ticket: {} }), (error) => {
    return error.code === PAIR_ERROR.NO_LAUNCH_TOKEN
  })
})

test('confirm binds one device and exposes prefixes only', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    const started = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    const devicePubKey = newDevicePublicKey()
    const result = await pairing.confirm(
      bindPayload({ slotId: started.slotId, nonce: newNonce(), devicePubKey }),
      { sessionId: 'session-1' },
    )
    assert.equal(result.ok, true)
    assert.equal(result.status, 'bound')
    assert.equal(result.slotIdPrefix, started.slotId.slice(0, 8))
    assert.equal(result.deviceKeyPrefix.length, 8)
    assert.equal(result.sessionId, 'session-1')

    const view = await pairing.status()
    assert.equal(view.bound, true)
    assert.equal(view.status, 'bound')
    assert.equal(view.sessionId, 'session-1')
    assert.equal(view.devicePubKeyPrefix, devicePubKey.slice(0, 12))
    // The full device key is never part of the status view.
    assert.equal('devicePubKey' in view, false)
  } finally {
    await home.cleanup()
  }
})

test('confirm is idempotent for the same device', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    const started = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    const devicePubKey = newDevicePublicKey()
    const nonce = newNonce()
    const first = await pairing.confirm(
      bindPayload({ slotId: started.slotId, nonce, devicePubKey }),
      { sessionId: 's1' },
    )
    const again = await pairing.confirm(
      bindPayload({ slotId: started.slotId, nonce, devicePubKey }),
      { sessionId: 's2' },
    )
    assert.equal(first.ok, true)
    assert.equal(again.ok, true)
    assert.equal(again.idempotent, true)
    assert.equal(again.sessionId, 's2')
  } finally {
    await home.cleanup()
  }
})

test('a second device rebinds the slot and records the replaced prefix', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    const started = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    const first = newDevicePublicKey()
    const second = newDevicePublicKey()
    const a = await pairing.confirm(
      bindPayload({ slotId: started.slotId, nonce: newNonce(), devicePubKey: first }),
      { sessionId: 's-a' },
    )
    const b = await pairing.confirm(
      bindPayload({ slotId: started.slotId, nonce: newNonce(), devicePubKey: second }),
      { sessionId: 's-b' },
    )
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(b.replacedDeviceKeyPrefix, a.deviceKeyPrefix)
    const view = await pairing.status()
    assert.equal(view.deviceKeyPrefix, b.deviceKeyPrefix)
    assert.equal(view.replacedDeviceKeyPrefix, a.deviceKeyPrefix)
    assert.equal(view.sessionId, 's-b')
  } finally {
    await home.cleanup()
  }
})

test('a stale slot is rejected without poisoning the live slot', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    const stale = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    const live = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    const result = await pairing.confirm(
      bindPayload({ slotId: stale.slotId, nonce: newNonce(), devicePubKey: newDevicePublicKey() }),
      {},
    )
    assert.deepEqual(result, { ok: false, code: PAIR_ERROR.SLOT_MISMATCH })
    const view = await pairing.status()
    assert.equal(view.status, 'waiting')
    assert.equal(view.slotIdPrefix, live.slotId.slice(0, 8))
  } finally {
    await home.cleanup()
  }
})

test('replayed nonce with a different device is rejected', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    const started = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    const nonce = newNonce()
    const a = await pairing.confirm(
      bindPayload({ slotId: started.slotId, nonce, devicePubKey: newDevicePublicKey() }),
      {},
    )
    assert.equal(a.ok, true)
    const replay = await pairing.confirm(
      bindPayload({ slotId: started.slotId, nonce, devicePubKey: newDevicePublicKey() }),
      {},
    )
    assert.deepEqual(replay, { ok: false, code: PAIR_ERROR.NONCE_REPLAYED })
  } finally {
    await home.cleanup()
  }
})

test('an invalid device key is rejected before any state is written', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    const started = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    const bad = await pairing.confirm(
      { slotId: started.slotId, nonce: newNonce(), devicePubKey: 'not-a-key' },
      {},
    )
    assert.deepEqual(bad, { ok: false, code: PAIR_ERROR.INVALID_DEVICE_KEY })
    assert.equal((await pairing.status()).bound, false)
  } finally {
    await home.cleanup()
  }
})

test('an invalid nonce is rejected', async () => {
  const home = await makeDshHome()
  try {
    const { pairing } = makeService(home.dir)
    const started = await pairing.startPair({ baseUrl: BASE, token: TOKEN })
    const result = await pairing.confirm(
      { slotId: started.slotId, nonce: 'short', devicePubKey: newDevicePublicKey() },
      {},
    )
    assert.deepEqual(result, { ok: false, code: PAIR_ERROR.NONCE_MISMATCH })
  } finally {
    await home.cleanup()
  }
})


test('the readable pairing code binds a slot without a QR fragment', async () => {
  const home = await makeDshHome()
  try {
    const { store, pairing } = makeService(home.dir)
    const started = await pairing.startPair({ baseUrl: 'https://dsh.example.test', token: 'launch-token' })
    assert.equal(started.ok, true)
    assert.match(started.pairCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    // The view offers the code so the Plugins page can show it.
    assert.equal((await store.redacted()).pairCode, started.pairCode)

    const result = await pairing.confirm({
      code: started.pairCode,
      nonce: newNonce(),
      devicePubKey: newDevicePublicKey(),
      name: 'nova 14',
    }, { sessionId: 'session-code' })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'bound')
    assert.equal(result.sessionId, 'session-code')
    // Once bound the code is no longer part of the redacted view.
    const view = await store.redacted()
    assert.equal(view.bound, true)
    assert.equal('pairCode' in view, false)
  } finally {
    await home.cleanup()
  }
})

test('a wrong pairing code is refused without touching the slot', async () => {
  const home = await makeDshHome()
  try {
    const { store, pairing } = makeService(home.dir)
    const started = await pairing.startPair({ baseUrl: 'https://dsh.example.test', token: 'launch-token' })
    const wrong = started.pairCode === 'AAAA-AAAA' ? 'BBBB-BBBB' : 'AAAA-AAAA'
    const result = await pairing.confirm({
      code: wrong,
      nonce: newNonce(),
      devicePubKey: newDevicePublicKey(),
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, PAIR_ERROR.CODE_MISMATCH)
    assert.equal((await store.redacted()).bound, false)
  } finally {
    await home.cleanup()
  }
})

test('mintPairCode stays readable and pairCodeMatches ignores case and padding', () => {
  for (let i = 0; i < 32; i += 1) {
    const code = mintPairCode()
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    // No look-alike characters a phone keyboard makes ambiguous.
    assert.equal(/[01OI]/.test(code), false)
  }
  assert.equal(pairCodeMatches('k7qm-3zpa', 'K7QM-3ZPA'), true)
  assert.equal(pairCodeMatches('K7QM-3ZPB', 'K7QM-3ZPA'), false)
  assert.equal(pairCodeMatches('', 'K7QM-3ZPA'), false)
  assert.equal(pairCodeMatches(undefined, 'K7QM-3ZPA'), false)
})
