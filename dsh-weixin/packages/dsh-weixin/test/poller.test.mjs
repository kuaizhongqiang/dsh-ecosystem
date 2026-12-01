import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_BACKOFF,
  PerAccountPoller,
  PollerManager,
  isStaleTokenError,
} from '../src/poller.mjs'

function fastTimers() {
  return {
    setTimeout(fn) {
      const timer = setImmediate(fn)
      timer?.unref?.()
      return timer
    },
    clearTimeout(timer) {
      clearImmediate(timer)
    },
  }
}

async function waitFor(predicate, { timeoutMs = 2000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function hangingApi() {
  return {
    getUpdates({ signal }) {
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  }
}

test('isStaleTokenError recognises -14 and auth failures', () => {
  assert.equal(isStaleTokenError({ ret: -14 }), true)
  assert.equal(isStaleTokenError({ errcode: -14 }), true)
  assert.equal(isStaleTokenError({ code: 'STALE_TOKEN' }), true)
  assert.equal(isStaleTokenError({ code: 'AUTH_FAILED' }), true)
  assert.equal(isStaleTokenError({ ret: 0 }), false)
  assert.equal(isStaleTokenError(null), false)
})

test('the poll loop processes batches and advances the cursor', async (t) => {
  let cursor = ''
  const calls = []
  const states = []
  const api = {
    async getUpdates({ cursor: value }) {
      calls.push(value)
      await new Promise((resolve) => setTimeout(resolve, 1))
      return { ret: 0, msgs: [], get_updates_buf: `cursor-${calls.length}` }
    },
  }
  const poller = new PerAccountPoller({
    account: { id: 'bot-1', botToken: 't' },
    api,
    cursor: () => cursor,
    onBatch: async (response) => {
      cursor = response.get_updates_buf
    },
    onStatus: (snapshot) => states.push(snapshot.state),
    timers: fastTimers(),
  })
  poller.start()
  await waitFor(() => calls.length >= 3, { label: 'three getUpdates calls' })
  await poller.stop()
  assert.deepEqual(calls.slice(0, 3), ['', 'cursor-1', 'cursor-2'])
  assert.ok(states.includes('connected'))
  assert.equal(poller.snapshot().running, false)
})

test('-14 stops the loop immediately and reports needs-login', async () => {
  let calls = 0
  const stale = []
  const states = []
  const api = {
    async getUpdates() {
      calls += 1
      return { ret: -14, errcode: -14, errmsg: 'token expired' }
    },
  }
  const poller = new PerAccountPoller({
    account: { id: 'bot-1', botToken: 't' },
    api,
    onBatch: async () => {},
    onStatus: (snapshot) => states.push(snapshot.state),
    onStaleToken: async (account, error) => stale.push({ account, error }),
    timers: fastTimers(),
  })
  poller.start()
  await waitFor(() => poller.snapshot().state === 'needs-login', { label: 'needs-login' })
  assert.equal(calls, 1)
  assert.equal(stale.length, 1)
  assert.equal(stale[0].account.id, 'bot-1')
  assert.equal(stale[0].error.code, '-14')
  assert.ok(states.includes('needs-login'))
})

test('transport errors back off and a later success resets the attempts', async () => {
  let calls = 0
  const states = []
  const api = {
    async getUpdates() {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 1))
      if (calls === 1) throw Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' })
      return { ret: 0, msgs: [], get_updates_buf: 'c' }
    },
  }
  const poller = new PerAccountPoller({
    account: { id: 'bot-1', botToken: 't' },
    api,
    onBatch: async () => {},
    onStatus: (snapshot) => states.push(snapshot.state),
    timers: fastTimers(),
    backoff: { initialMs: 1, maxMs: 2, factor: 2, maxAttempts: 10 },
  })
  poller.start()
  await waitFor(() => poller.snapshot().state === 'connected' && calls >= 2, {
    label: 'reconnect',
  })
  assert.ok(states.includes('reconnecting'))
  assert.equal(poller.snapshot().attempts, 0)
  await poller.stop()
})

test('an endless failing loop reaches the error state without exiting', async () => {
  const states = []
  let calls = 0
  const api = {
    async getUpdates() {
      calls += 1
      throw Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' })
    },
  }
  const poller = new PerAccountPoller({
    account: { id: 'bot-1', botToken: 't' },
    api,
    onBatch: async () => {},
    onStatus: (snapshot) => states.push(snapshot.state),
    timers: fastTimers(),
    backoff: { initialMs: 1, maxMs: 2, factor: 2, maxAttempts: 3 },
  })
  poller.start()
  await waitFor(() => poller.snapshot().state === 'error', { label: 'error state' })
  assert.ok(poller.snapshot().attempts >= 3)
  assert.ok(calls >= 3)
  await poller.stop()
})

test('stop aborts an in-flight getUpdates and leaves no timer', async () => {
  const states = []
  let stopped = false
  const api = hangingApi()
  const poller = new PerAccountPoller({
    account: { id: 'bot-1', botToken: 't' },
    api,
    onBatch: async () => {},
    onStatus: (snapshot) => states.push(snapshot.state),
    timers: fastTimers(),
  })
  poller.start()
  await waitFor(() => poller.snapshot().state === 'running', { label: 'running' })
  const stop = poller.stop().then(() => {
    stopped = true
  })
  await stop
  assert.equal(stopped, true)
  assert.equal(poller.snapshot().state, 'stopped')
  assert.equal(poller.snapshot().running, false)
})

test('PollerManager starts one poller per account and restarts on a token change', async () => {
  const created = []
  const batches = []
  const api = (account) => {
    created.push(account.id)
    return {
      async getUpdates({ signal }) {
        if (signal?.aborted) {
          const error = new Error('aborted')
          error.name = 'AbortError'
          throw error
        }
        return { ret: 0, msgs: [], get_updates_buf: account.id }
      },
    }
  }
  const manager = new PollerManager({
    apiFactory: (account) => api(account),
    onBatch: async (account, response) => batches.push([account.id, response.get_updates_buf]),
    timers: fastTimers(),
  })
  await manager.sync([{ id: 'a', botToken: 't1', baseurl: 'u', cursor: '' }])
  assert.deepEqual(created, ['a'])
  assert.equal(manager.snapshots().length, 1)
  await manager.sync([{ id: 'a', botToken: 't1', baseurl: 'u', cursor: '' }])
  assert.deepEqual(created, ['a'])
  await manager.sync([{ id: 'a', botToken: 't2', baseurl: 'u', cursor: '' }])
  assert.deepEqual(created, ['a', 'a'])
  await manager.stopAll()
  assert.equal(manager.snapshots().length, 0)
})

test('default backoff is the documented 2s→60s curve', () => {
  assert.equal(DEFAULT_BACKOFF.initialMs, 2000)
  assert.equal(DEFAULT_BACKOFF.maxMs, 60000)
  assert.equal(DEFAULT_BACKOFF.maxAttempts, 10)
})
