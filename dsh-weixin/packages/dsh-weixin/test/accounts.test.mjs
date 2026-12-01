import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  ACCOUNT_STATUS,
  AccountStore,
  createAccountStore,
  defaultAccountsFile,
} from '../src/accounts.mjs'

async function tempHome(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-accounts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function sample(overrides = {}) {
  return {
    id: 'bot-1',
    botId: 'bot-1@im.bot',
    botToken: 'secret-token-1',
    baseurl: 'https://ilinkai.weixin.qq.com',
    owner: 'owner-1@im.wechat',
    label: '我的微信',
    status: 'connected',
    ...overrides,
  }
}

test('store writes accounts.json atomically with 0600 and dir 0700', async (t) => {
  const home = await tempHome(t)
  const store = createAccountStore({ dshHome: home })
  await store.load()
  await store.upsert(sample())
  await store.upsert(sample({ id: 'bot-2', botId: 'bot-2@im.bot', owner: 'owner-2@im.wechat' }))
  await store.flush()

  const file = defaultAccountsFile(home)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal((await stat(join(home, 'weixin'))).mode & 0o777, 0o700)
  const payload = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(payload.version, 1)
  assert.deepEqual(Object.keys(payload.accounts).sort(), ['bot-1', 'bot-2'])
  assert.equal(payload.accounts['bot-1'].botToken, 'secret-token-1')

  const reloaded = createAccountStore({ dshHome: home })
  await reloaded.load()
  assert.equal(reloaded.list().length, 2)
  assert.equal(reloaded.defaultAccountId, 'bot-1')
})

test('cursor, context tokens and lastInboundAt persist per account', async (t) => {
  const home = await tempHome(t)
  const store = createAccountStore({ dshHome: home })
  await store.load()
  await store.upsert(sample())
  await store.setCursor('bot-1', 'cursor-1')
  await store.setContextToken('bot-1', 'owner-1@im.wechat', 'ctx-1')
  await store.markInbound('bot-1', 'owner-1@im.wechat', 1796000000123)

  assert.equal(store.getContextToken('bot-1', 'bot-1:owner-1@im.wechat'), 'ctx-1')
  assert.equal(store.lastInboundAt('bot-1:owner-1@im.wechat'), 1796000000123)
  const account = store.get('bot-1')
  assert.equal(account.cursor, 'cursor-1')
  assert.equal(account.contextTokens['owner-1@im.wechat'], 'ctx-1')

  const reloaded = createAccountStore({ dshHome: home })
  await reloaded.load()
  assert.equal(reloaded.get('bot-1').cursor, 'cursor-1')
  assert.equal(reloaded.getContextToken('bot-1', 'owner-1@im.wechat'), 'ctx-1')
  assert.equal(reloaded.lastInboundAt('bot-1:owner-1@im.wechat'), 1796000000123)
})

test('public view never exposes tokens, cursors or raw owner ids', async (t) => {
  const home = await tempHome(t)
  const store = createAccountStore({ dshHome: home })
  await store.load()
  await store.upsert(sample())
  await store.setCursor('bot-1', 'cursor-secret')
  await store.setContextToken('bot-1', 'owner-1@im.wechat', 'ctx-secret')

  const [view] = store.publicAccounts()
  assert.equal(view.id, 'bot-1')
  assert.equal(view.tokenMasked, 'secr***')
  assert.equal(view.owner, 'owne***@im.wechat')
  assert.equal(view.cursorLength, 'cursor-secret'.length)
  assert.equal(view.contextTokenCount, 1)
  assert.equal(JSON.stringify(view).includes('secret-token-1'), false)
  assert.equal(JSON.stringify(view).includes('cursor-secret'), false)
  assert.equal(JSON.stringify(view).includes('ctx-secret'), false)
})

test('clearToken keeps the account but removes credentials and cursor', async (t) => {
  const home = await tempHome(t)
  const store = createAccountStore({ dshHome: home })
  await store.load()
  await store.upsert(sample())
  await store.setCursor('bot-1', 'c1')
  await store.clearToken('bot-1')
  const account = store.get('bot-1')
  assert.equal(account.botToken, '')
  assert.equal(account.cursor, '')
  assert.equal(account.status, ACCOUNT_STATUS.NEEDS_LOGIN)
  assert.equal(store.connectorAccount().state, 'out')
})

test('a corrupt file is quarantined and the store starts empty', async (t) => {
  const home = await tempHome(t)
  const file = defaultAccountsFile(home)
  await mkdir(join(home, 'weixin'), { recursive: true, mode: 0o700 })
  await writeFile(file, '{not json', 'utf8')
  const store = createAccountStore({ dshHome: home })
  await store.load()
  assert.equal(store.list().length, 0)
  const files = await readFile(file, 'utf8').catch(() => null)
  assert.equal(files, null)
})

test('a CLI write between Host mutations is preserved on the next write', async (t) => {
  const home = await tempHome(t)
  const file = defaultAccountsFile(home)
  const store = createAccountStore({ dshHome: home })
  await store.load()
  await store.upsert(sample({ id: 'bot-a', botId: 'bot-a@im.bot', owner: 'a@im.wechat' }))

  // Simulate `weixin-cli auth login` adding another account out of process.
  const payload = JSON.parse(await readFile(file, 'utf8'))
  payload.accounts['bot-b'] = {
    ...payload.accounts['bot-a'],
    id: 'bot-b',
    botId: 'bot-b@im.bot',
    botToken: 'secret-token-2',
    owner: 'b@im.wechat',
    label: '第二个微信',
    cursor: '',
  }
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })

  await store.setCursor('bot-a', 'cursor-a')
  const reread = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(reread.accounts['bot-a'].cursor, 'cursor-a')
  assert.equal(reread.accounts['bot-b'].botToken, 'secret-token-2')

  await store.reload()
  assert.deepEqual(store.list().map((account) => account.id).sort(), ['bot-a', 'bot-b'])
})

test('multiple tokens are offered to QR login, newest first', async (t) => {
  const home = await tempHome(t)
  let now = 1000
  const store = createAccountStore({ dshHome: home, now: () => now })
  await store.load()
  await store.upsert(sample({ id: 'a', botId: 'a@im.bot', owner: 'a@im.wechat', botToken: 't-a' }))
  now = 2000
  await store.upsert(sample({ id: 'b', botId: 'b@im.bot', owner: 'b@im.wechat', botToken: 't-b' }))
  assert.deepEqual(store.tokens(), ['t-b', 't-a'])
})

test('an unknown status is rejected', async (t) => {
  const home = await tempHome(t)
  const store = new AccountStore({ dshHome: home })
  await store.load()
  await store.upsert(sample())
  await assert.rejects(() => store.setStatus('bot-1', 'bogus'), /unknown account status/)
})
