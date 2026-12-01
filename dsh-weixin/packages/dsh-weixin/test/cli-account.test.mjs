import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createAccountStore } from '../src/accounts.mjs'
import { registerCliAccount, cliExecutable } from '../src/cli.mjs'

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-weixin-connector-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const store = createAccountStore({ dshHome: home, log: () => {} })
  await store.load()
  await store.upsert({
    id: 'bot-1',
    botId: 'bot-1@im.bot',
    botToken: 'token',
    owner: 'owner@im.wechat',
    status: 'connected',
    default: true,
  })
  let registration
  const ctx = {
    cliAccounts: {
      register(value) {
        registration = value
        return { dispose: async () => {} }
      },
    },
  }
  registerCliAccount(ctx, { store, logger: () => {} })
  return { store, registration }
}

function controlFor(events) {
  return {
    stage(phase) {
      events.push(['stage', phase])
    },
    offer(url) {
      events.push(['offer', url])
      return true
    },
    publish(account) {
      events.push(['publish', account])
    },
    async run(command, args, _signal, options) {
      events.push(['run', command, args])
      options?.onLine?.('stdout', 'QR_URL https://weixin.qq.com/qr-login')
      return { exitCode: 0, stdout: '{"authorized":true}', stderr: '' }
    },
  }
}

test('the connector uses the package CLI and actual onLine stream signature', async (t) => {
  const { registration } = await setup(t)
  assert.equal(registration.name, 'weixin')
  assert.equal(registration.packageName, '@kuaizhongqiang/dsh-weixin')
  assert.equal(registration.cli.executable, cliExecutable())
  assert.match(cliExecutable(), /bin[\\/]weixin-cli\.mjs$/)
  assert.equal(registration.check, 'check')
  assert.ok(registration.authorizationHosts.includes('weixin.qq.com'))
  assert.equal(typeof registration.copy, 'function')
  assert.equal(typeof registration.present, 'function')

  const events = []
  await registration.perform('connect', controlFor(events), new AbortController().signal)
  assert.deepEqual(events.find((entry) => entry[0] === 'offer'), [
    'offer',
    'https://weixin.qq.com/qr-login',
  ])
  assert.ok(events.some((entry) => entry[0] === 'publish' && entry[1].state === 'in'))
})

test('present maps connected/needs-rescan accounts to page phases', async (t) => {
  const { store, registration } = await setup(t)
  const text = (key) => key
  const view = (account) => ({ account })
  assert.equal(registration.present(view(store.connectorAccount()), text).phase, 'connected')
  await store.setStatus('bot-1', 'needs-login', { code: '-14' })
  const out = registration.present(view(store.connectorAccount()), text)
  assert.equal(out.phase, 'disconnected')
  assert.equal(out.status, 'needsRescan')
})
