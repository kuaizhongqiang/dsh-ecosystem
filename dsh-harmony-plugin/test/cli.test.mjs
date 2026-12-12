import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { decodeQrUrl } from '../src/pairing.mjs'
import { bindPayload, makeDshHome, newDevicePublicKey, newNonce } from './helpers.mjs'

const CLI = fileURLToPath(new URL('../bin/harmony-cli.mjs', import.meta.url))
const TOKEN = 'launch-token-test-value-0123456789'

function run(args, env) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      {
        encoding: 'utf8',
        env: { ...process.env, DSH_PUBLIC_URL: '', DSH_LAUNCH_TOKEN: '', ...env },
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
        resolve({ code, stdout, stderr })
      },
    )
  })
}

function jsonLine(stdout) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{') && line.endsWith('}'))
  return lines.length === 0 ? null : JSON.parse(lines[lines.length - 1])
}

test('status on an empty home reports waiting', async () => {
  const home = await makeDshHome()
  try {
    const result = await run(['status', '--json'], { DSH_HOME: home.dir })
    assert.equal(result.code, 0)
    const value = jsonLine(result.stdout)
    assert.equal(value.ok, true)
    assert.equal(value.status, 'waiting')
    assert.equal(value.bound, false)
    assert.equal(value.slotIdPrefix, '')
  } finally {
    await home.cleanup()
  }
})

test('pair without a base url fails with NO_PUBLIC_URL and exit 3', async () => {
  const home = await makeDshHome()
  try {
    const result = await run(['pair', '--json', '--no-wait'], { DSH_HOME: home.dir })
    assert.equal(result.code, 3)
    const value = jsonLine(result.stdout)
    assert.equal(value.ok, false)
    assert.equal(value.code, 'NO_PUBLIC_URL')
  } finally {
    await home.cleanup()
  }
})

test('pair prints QR_URL first and never leaks the token outside it', async () => {
  const home = await makeDshHome()
  try {
    const result = await run(
      ['pair', '--json', '--no-wait', '--base-url', 'https://dsh.example', '--token', TOKEN, '--name', 'nova'],
      { DSH_HOME: home.dir },
    )
    assert.equal(result.code, 0)
    const lines = result.stdout.split(/\r?\n/)
    assert.match(lines[0], /^QR_URL https:\/\/dsh\.example\/\?token=/)
    assert.equal(result.stderr.includes(TOKEN), false)

    const value = jsonLine(result.stdout)
    assert.equal(value.ok, true)
    assert.equal(value.status, 'waiting')
    assert.equal(value.loopback, false)
    assert.equal('token' in value, false)
    const ticket = decodeQrUrl(value.qrUrl)
    assert.equal(ticket.v, 3)
    assert.equal(ticket.name, 'nova')
    assert.equal(ticket.slotId.startsWith(value.slotIdPrefix), true)
  } finally {
    await home.cleanup()
  }
})

test('a loopback base url is still usable but warns', async () => {
  const home = await makeDshHome()
  try {
    const result = await run(
      ['pair', '--json', '--no-wait', '--base-url', 'http://127.0.0.1:3080', '--token', TOKEN],
      { DSH_HOME: home.dir },
    )
    assert.equal(result.code, 0)
    assert.match(result.stderr, /回环地址/)
    assert.equal(jsonLine(result.stdout).loopback, true)
  } finally {
    await home.cleanup()
  }
})

test('bind, status and devices share the same single slot', async () => {
  const home = await makeDshHome()
  try {
    const pair = await run(
      ['pair', '--json', '--no-wait', '--base-url', 'https://dsh.example', '--token', TOKEN],
      { DSH_HOME: home.dir },
    )
    const qr = jsonLine(pair.stdout)
    const ticket = decodeQrUrl(qr.qrUrl)

    const payload = bindPayload({
      slotId: ticket.slotId,
      nonce: newNonce(),
      devicePubKey: newDevicePublicKey(),
      name: 'nova',
    })
    const bound = await run(['bind', '--json', '--payload', JSON.stringify(payload), '--session-id', 'session-7'], {
      DSH_HOME: home.dir,
    })
    assert.equal(bound.code, 0)
    const bindView = jsonLine(bound.stdout)
    assert.equal(bindView.ok, true)
    assert.equal(bindView.status, 'bound')
    assert.equal(bindView.sessionId, 'session-7')

    const status = await run(['status', '--json'], { DSH_HOME: home.dir })
    const statusView = jsonLine(status.stdout)
    assert.equal(statusView.bound, true)
    assert.equal(statusView.deviceKeyPrefix, bindView.deviceKeyPrefix)
    // The full device public key never leaves binding.json.
    assert.equal('devicePubKey' in statusView, false)

    const devices = await run(['devices', '--json'], { DSH_HOME: home.dir })
    const devicesView = jsonLine(devices.stdout)
    assert.equal(devicesView.count, 1)
    assert.equal(devicesView.devices[0].deviceKeyPrefix, bindView.deviceKeyPrefix)
  } finally {
    await home.cleanup()
  }
})

test('a mismatched slot fails the bind with exit 4 and leaves the slot waiting', async () => {
  const home = await makeDshHome()
  try {
    await run(['pair', '--json', '--no-wait', '--base-url', 'https://dsh.example', '--token', TOKEN], {
      DSH_HOME: home.dir,
    })
    const payload = bindPayload({
      slotId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      nonce: newNonce(),
      devicePubKey: newDevicePublicKey(),
    })
    const result = await run(['bind', '--json', '--payload', JSON.stringify(payload)], { DSH_HOME: home.dir })
    assert.equal(result.code, 4)
    const value = jsonLine(result.stdout)
    assert.equal(value.ok, false)
    assert.equal(value.code, 'SLOT_MISMATCH')
    const status = await run(['status', '--json'], { DSH_HOME: home.dir })
    assert.equal(jsonLine(status.stdout).status, 'waiting')
  } finally {
    await home.cleanup()
  }
})

test('an unknown command exits 2', async () => {
  const home = await makeDshHome()
  try {
    const result = await run(['nonsense', '--json'], { DSH_HOME: home.dir })
    assert.equal(result.code, 2)
    assert.equal(jsonLine(result.stdout).code, 'UNKNOWN_COMMAND')
  } finally {
    await home.cleanup()
  }
})

test('a launch-token.json file supplies both the token and the base url', async () => {
  const home = await makeDshHome()
  try {
    const { writeFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    await writeFile(
      join(home.dir, 'launch-token.json'),
      JSON.stringify({
        token: TOKEN,
        url: 'https://dsh.example/?token=launcher',
        port: 443,
        source: 'dsh-launcher',
        version: 1,
      }),
    )
    const result = await run(['pair', '--json', '--no-wait'], { DSH_HOME: home.dir })
    assert.equal(result.code, 0)
    const value = jsonLine(result.stdout)
    assert.match(value.qrUrl, /^https:\/\/dsh\.example\/\?token=launch-token-test-value/)
  } finally {
    await home.cleanup()
  }
})

test('resolveAuthorizationHosts derives the public host and honours explicit hosts', async () => {
  const { resolveAuthorizationHosts } = await import('../src/cli.mjs')
  assert.deepEqual(resolveAuthorizationHosts(undefined, 'https://dsh.example.test'), ['dsh.example.test'])
  assert.deepEqual(resolveAuthorizationHosts([], 'https://dsh.example.test:8443'), ['dsh.example.test'])
  assert.deepEqual(
    resolveAuthorizationHosts(['Example.TEST', 'https://other.test/x'], 'https://ignored.test'),
    ['example.test', 'other.test'],
  )
  assert.deepEqual(resolveAuthorizationHosts([], ''), [])
})
