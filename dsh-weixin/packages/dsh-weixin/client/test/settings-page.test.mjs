/**
 * Browser-half unit tests for the Weixin settings page (issue #75).
 *
 * The page is a no-build module-loader entry, so the test installs a fake
 * `window.__ModuleLoader__`, materializes the factory with a stub React, and
 * exercises the registration contract and the pure draft/validation helpers.
 * Rendering itself is verified against a real DSH Web profile; these tests keep
 * the write semantics (paths, unset, units, validation) covered without a DOM.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

/** Minimal React surface used by the factory; components are never rendered here. */
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useCallback: (callback) => callback,
  useEffect: () => {},
  useMemo: (compute) => compute(),
  useState: (initial) => [initial, () => {}],
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
}

const registrations = []
globalThis.window = {
  __ModuleLoader__: {
    load(registration) {
      registrations.push(registration)
    },
  },
}

await import(`${new URL('../index.js', import.meta.url).href}?test=1`)
assert.equal(registrations.length, 1, 'the entry registers exactly one module factory')
const registration = registrations[0]
assert.equal(registration.id, '@kuaizhongqiang/dsh-weixin')
const page = registration.factory((specifier) => {
  assert.equal(specifier, 'react', 'the factory only takes React from the module table')
  return React
})

/** @returns {object} a resolved settings section matching docs/001-design.md §12. */
function resolvedSettings() {
  return {
    enabled: true,
    workspace: '/tmp/weixin/workspace',
    defaultPreset: 'standard',
    model: '',
    streaming: { enabled: true, minIntervalMs: 2500, maxChunksPerTurn: 4, placeholderAfterMs: 4000 },
    flow: { autoNewIdleDays: 7, autoNewTurns: 200, idleDisposeMinutes: 30 },
    security: {
      allowlist: ['peer-a'],
      approvalTimeoutMs: 60000,
      maxApprovalsPerTurn: 3,
      dailyInbound: 200,
      dailyOutbound: 200,
      mediaMaxBytes: 25 * 1024 * 1024,
      denyToolPrefixes: [],
    },
    notify: { onTurnEnd: false, onError: true, quietHours: '' },
    log: { level: 'info' },
  }
}

/** A fake client context plus the slot registrations it collected. */
function createContext() {
  const state = { active: 'zh' }
  const dictionaries = new Map()
  const slots = []
  const ctx = {
    effect(effect) {
      return effect()
    },
    locale: {
      register(namespace, dicts) {
        dictionaries.set(namespace, dicts)
        return () => dictionaries.delete(namespace)
      },
      bind(namespace) {
        return (key) => dictionaries.get(namespace)?.[state.active]?.[key] ?? key
      },
    },
    slots: {
      inject(_slot, register) {
        return register()
      },
      register(options, component) {
        slots.push({ options, component })
        return () => {}
      },
    },
    configForms: {
      get(entryId) {
        assert.equal(entryId, 'weixin')
        return {
          getSnapshot: () => ({ status: 'ready', value: resolvedSettings(), revision: 3, writable: true, mode: 'host' }),
          subscribe: () => () => {},
        }
      },
    },
  }
  return { ctx, slots, dictionaries, setLocale: (locale) => { state.active = locale } }
}

test('apply registers the weixin section and icon with a locale-following label', () => {
  const { ctx, slots, setLocale } = createContext()
  page.apply(ctx)
  assert.deepEqual(page.inject, ['slots', 'locale', 'configForms'])

  const section = slots.find((slot) => slot.options.name === 'settings.section')
  assert.ok(section, 'settings.section is registered')
  assert.equal(section.options.id, 'weixin')
  assert.equal(section.options.order, 60)
  assert.equal(section.options.locale, 'settings.weixin')
  assert.equal(section.options.label(), '微信')
  setLocale('en')
  assert.equal(section.options.label(), 'WeChat', 'the label thunk follows the active locale')

  const icon = slots.find((slot) => slot.options.name === 'settings.section.icon')
  assert.ok(icon, 'settings.section.icon is registered')
  assert.equal(icon.options.id, 'weixin')
})

test('the page groups document the narrowed configuration-only scope', () => {
  assert.deepEqual(page.__test__.GROUPS.map((group) => group.id), ['behavior', 'security', 'notify', 'diagnostics'])
  const diagnostics = page.__test__.GROUPS.find((group) => group.id === 'diagnostics')
  assert.deepEqual(diagnostics.fields.map((field) => field.key), ['log.level'])
})

test('draftFrom fills the documented §12 defaults when the Host resolved nothing', () => {
  const draft = page.__test__.draftFrom(undefined)
  assert.equal(draft.enabled, true)
  assert.equal(draft.defaultPreset, 'standard')
  assert.equal(draft['streaming.minIntervalMs'], 2500)
  assert.equal(draft['flow.autoNewTurns'], 200)
  assert.equal(draft['security.mediaMaxBytes'], 25)
  assert.equal(draft['security.allowlist'], '')
  assert.equal(draft['log.level'], 'info')
})

test('buildOps emits precise paths and converts the MiB editor to bytes', () => {
  const { draftFrom, buildOps, FIELDS } = page.__test__
  const initial = draftFrom(resolvedSettings())
  const next = {
    ...initial,
    'streaming.enabled': false,
    'streaming.maxChunksPerTurn': '6',
    'security.allowlist': ' peer-a \npeer-b\n\npeer-a ',
    'security.mediaMaxBytes': '30',
    'notify.quietHours': '23:00-07:00',
    model: 'deepseek-v4',
  }
  const { ops, errors } = buildOps(FIELDS, initial, next)
  assert.deepEqual(errors, {})
  assert.deepEqual(ops, [
    { op: 'set', path: ['model'], value: 'deepseek-v4' },
    { op: 'set', path: ['streaming', 'enabled'], value: false },
    { op: 'set', path: ['streaming', 'maxChunksPerTurn'], value: 6 },
    { op: 'set', path: ['security', 'allowlist'], value: ['peer-a', 'peer-b'] },
    { op: 'set', path: ['security', 'mediaMaxBytes'], value: 30 * 1024 * 1024 },
    { op: 'set', path: ['notify', 'quietHours'], value: '23:00-07:00' },
  ])
})

test('buildOps omits unchanged fields and clears optional fields with unset', () => {
  const { draftFrom, buildOps, FIELDS } = page.__test__
  const initial = draftFrom(resolvedSettings())
  assert.deepEqual(buildOps(FIELDS, initial, { ...initial }), { ops: [], errors: {} })

  const cleared = { ...initial, model: 'old-model', 'notify.quietHours': '23:00-07:00' }
  const next = { ...cleared, model: '   ', 'notify.quietHours': '' }
  const { ops, errors } = buildOps(FIELDS, cleared, next)
  assert.deepEqual(errors, {})
  assert.deepEqual(ops, [
    { op: 'unset', path: ['model'] },
    { op: 'unset', path: ['notify', 'quietHours'] },
  ])
})

test('buildOps reports validation errors instead of writing invalid values', () => {
  const { draftFrom, buildOps, FIELDS } = page.__test__
  const initial = draftFrom(resolvedSettings())
  const next = {
    ...initial,
    'streaming.minIntervalMs': '',
    'streaming.maxChunksPerTurn': '0',
    'security.mediaMaxBytes': '0',
    'notify.quietHours': '25:00-07:00',
    'log.level': 'verbose',
  }
  const { ops, errors } = buildOps(FIELDS, initial, next)
  assert.equal(ops.length, 0)
  assert.equal(errors['streaming.minIntervalMs'], 'requiredNumber')
  assert.equal(errors['streaming.maxChunksPerTurn'], 'requiredNumber')
  assert.equal(errors['security.mediaMaxBytes'], 'requiredNumber')
  assert.equal(errors['notify.quietHours'], 'invalidQuietHours')
  assert.equal(errors['log.level'], 'invalidSelect')
})

test('locale dictionaries stay in sync', () => {
  const { zh, en } = page.__test__
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
})
