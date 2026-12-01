import assert from 'node:assert/strict'
import test from 'node:test'

import { Config, normalizeConfig, unwrap } from '../src/config.mjs'

test('Config declares the §12 defaults', () => {
  const parsed = Config({})
  const cfg = normalizeConfig(parsed, { dshHome: '/tmp/home' })
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.workspace, '/tmp/home/weixin/workspace')
  assert.equal(cfg.defaultPreset, 'standard')
  assert.equal(cfg.model, '')
  assert.deepEqual(cfg.streaming, {
    enabled: true,
    minIntervalMs: 2500,
    maxChunksPerTurn: 4,
    placeholderAfterMs: 4000,
  })
  assert.deepEqual(cfg.flow, { autoNewIdleDays: 7, autoNewTurns: 200, idleDisposeMinutes: 30 })
  assert.equal(cfg.security.mediaMaxBytes, 25 * 1024 * 1024)
  assert.deepEqual(cfg.security.allowlist, [])
  assert.equal(cfg.notify.onTurnEnd, false)
  assert.equal(cfg.notify.onError, true)
  assert.equal(cfg.notify.windowMs, 86_400_000)
  assert.equal(cfg.log.level, 'info')
})

test('top-level fields and groups are volatile for the settings form', () => {
  for (const field of ['enabled', 'workspace', 'defaultPreset', 'model', 'streaming', 'flow', 'security', 'notify', 'log']) {
    assert.equal(Config.dict[field]?.meta?.volatile, true, `${field} must be volatile`)
  }
  // A volatile group must not contain volatile children: Cordis rejects that.
  assert.equal(Config.dict.streaming.dict.enabled.meta.volatile, undefined)
  assert.equal(Config.dict.security.dict.allowlist.meta.volatile, undefined)
})

test('normalizeConfig reads volatile references and plain objects', () => {
  const parsed = Config({
    enabled: false,
    workspace: '/work',
    streaming: { minIntervalMs: 10, maxChunksPerTurn: 2 },
    security: { allowlist: ['a@im.wechat', ''] },
    log: { level: 'debug' },
  })
  assert.equal(typeof parsed.enabled.get, 'function')
  assert.equal(unwrap(parsed.enabled), false)
  const cfg = normalizeConfig(parsed, { dshHome: '/tmp/home' })
  assert.equal(cfg.enabled, false)
  assert.equal(cfg.workspace, '/work')
  assert.equal(cfg.streaming.minIntervalMs, 10)
  assert.equal(cfg.streaming.maxChunksPerTurn, 2)
  assert.deepEqual(cfg.security.allowlist, ['a@im.wechat'])
  assert.equal(cfg.log.level, 'debug')
})

test('normalizeConfig clamps malformed values instead of throwing', () => {
  const cfg = normalizeConfig(
    {
      streaming: { minIntervalMs: -1, maxChunksPerTurn: 0, placeholderAfterMs: 'x' },
      security: { approvalTimeoutMs: 10, maxApprovalsPerTurn: 0, mediaMaxBytes: -5 },
      log: { level: 'verbose' },
    },
    { dshHome: '/tmp/home' },
  )
  assert.equal(cfg.streaming.minIntervalMs, 0)
  assert.equal(cfg.streaming.maxChunksPerTurn, 1)
  assert.equal(cfg.streaming.placeholderAfterMs, 4000)
  assert.equal(cfg.security.approvalTimeoutMs, 1000)
  assert.equal(cfg.security.maxApprovalsPerTurn, 1)
  assert.equal(cfg.security.mediaMaxBytes, 1)
  assert.equal(cfg.log.level, 'info')
})
