import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, access } from 'node:fs/promises'

import { Config, apply, createHarmonyService, inject, name, version } from '../index.mjs'
import { makeDshHome } from './helpers.mjs'

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

test('bundle contract: name, version, inject, Config, apply', () => {
  assert.equal(name, 'harmony')
  assert.match(version, /^\d+\.\d+\.\d+$/)
  assert.equal(version, pkg.version)
  assert.deepEqual(inject, ['tools', 'cliAccounts'])
  assert.equal(typeof apply, 'function')
  assert.equal(typeof apply({}, {}), 'function')
})

test('config has a persistent single binding and no expiry knobs', () => {
  const defaults = Config({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.singleActiveBinding, true)
  assert.equal(defaults.allowRebindOnScan, true)
  assert.equal('pairingTtlMs' in defaults, false)
  assert.equal('pairingWaitMs' in defaults, false)
  assert.equal('refreshMs' in defaults, false)
})

test('Config is a Standard Schema so cordis can validate the row (issue #114)', () => {
  assert.equal(typeof Config?.['~standard']?.validate, 'function')
  const result = Config['~standard'].validate({ publicUrl: 'https://example.test' })
  assert.equal(result.issues, undefined)
  assert.equal(result.value.publicUrl, 'https://example.test')
  assert.equal(result.value.enabled, true)
  assert.equal(typeof result.value.cliWaitMs, 'number')
})

test('package metadata registers the bundle and the harmony-cli bin', () => {
  assert.equal(pkg.name, '@kuaizhongqiang/dsh-harmony')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.bin['harmony-cli'], './bin/harmony-cli.mjs')
})

test('apply registers both tools, the connector card and the pre-step listener', async () => {
  const home = await makeDshHome()
  try {
    const tools = []
    const accounts = []
    const events = []
    const ctx = {
      tools: {
        register(definition) {
          tools.push(definition)
          return () => {}
        },
      },
      cliAccounts: {
        register(registration) {
          accounts.push(registration)
          return { dispose() {} }
        },
      },
      on(event, listener) {
        events.push({ event, listener })
        return () => {}
      },
    }
    const dispose = apply(ctx, { dshHome: home.dir, logLevel: 'silent' })
    assert.deepEqual(tools.map((tool) => tool.name), ['harmony_status', 'harmony_devices'])
    // The Plugins-page account is registered one macrotask later (issue #117): a synchronous
    // call loses the account because `connectorAccounts` is not reachable yet.
    assert.equal(accounts.length, 0)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].name, 'harmony')
    assert.deepEqual(accounts[0].cli.program, 'harmony-cli')
    // The runtime validates every offered pairing link against these hosts; an
    // absent list made `offer()` throw and aborted the scan (issue #119).
    assert.ok(Array.isArray(accounts[0].authorizationHosts))
    assert.equal(events.length, 1)
    assert.equal(events[0].event, 'agent/pre-step')
    assert.equal(typeof events[0].listener, 'function')
    dispose()

    const status = await tools[0].execute({})
    assert.equal(status.bound, false)
    assert.equal(status.status, 'waiting')
  } finally {
    await home.cleanup()
  }
})

test('apply tolerates a context without the optional services', () => {
  const dispose = apply({}, { dshHome: process.env.TEMP ?? '/tmp', logLevel: 'silent' })
  assert.equal(typeof dispose, 'function')
  dispose()
})

test('createHarmonyService exposes the runtime pieces', async () => {
  const home = await makeDshHome()
  try {
    const service = createHarmonyService({ dshHome: home.dir, config: { logLevel: 'silent' } })
    assert.equal(typeof service.pairing.startPair, 'function')
    assert.equal(typeof service.listener, 'function')
    const view = await service.status()
    assert.equal(view.bound, false)
    assert.equal(view.status, 'waiting')
  } finally {
    await home.cleanup()
  }
})

test('the CLI entrypoint ships and contains no embedded credentials', async () => {
  const cli = new URL('../bin/harmony-cli.mjs', import.meta.url)
  await access(cli)
  const source = await readFile(cli, 'utf8')
  // The CLI reads the launcher's token file path, but never embeds a token.
  assert.match(source, /launch-token\.json/)
  assert.doesNotMatch(source, /token\s*[:=]\s*['"][A-Za-z0-9_-]{16,}['"]/)
  assert.doesNotMatch(source, /dsh-auth-[A-Za-z0-9_-]{8,}=/)
})
