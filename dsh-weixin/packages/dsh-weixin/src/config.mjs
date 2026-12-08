/**
 * Host Config schema for dsh-weixin (issue #68, docs/001-design.md §12).
 *
 * Only the settings page's fields live here; accounts and bot tokens belong to
 * `$DSH_HOME/weixin/accounts.json`. Every top-level field (and every group
 * object) is `.volatile()`: the settings service projects volatile fields, and
 * grouping the nested fields under one volatile object avoids Cordis'
 * "fixed object path" validation. A group object must not have volatile
 * children.
 */

import z from '@deepseek-ai/schemastery'
import { join } from 'node:path'

import { resolveDshHome } from './bridge/state.mjs'

const MIB = 1024 * 1024

const streamingSchema = z
  .object({
    enabled: z.boolean().default(true),
    minIntervalMs: z.natural().default(2500),
    maxChunksPerTurn: z.natural().min(1).default(4),
    placeholderAfterMs: z.natural().default(4000),
  })
  .default({
    enabled: true,
    minIntervalMs: 2500,
    maxChunksPerTurn: 4,
    placeholderAfterMs: 4000,
  })
  .volatile()

const flowSchema = z
  .object({
    autoNewIdleDays: z.natural().min(1).default(7),
    autoNewTurns: z.natural().min(1).default(200),
    idleDisposeMinutes: z.natural().min(1).default(30),
  })
  .default({ autoNewIdleDays: 7, autoNewTurns: 200, idleDisposeMinutes: 30 })
  .volatile()

const securitySchema = z
  .object({
    allowlist: z.array(z.string()).default([]),
    approvalTimeoutMs: z.natural().min(1000).default(60_000),
    maxApprovalsPerTurn: z.natural().min(1).default(3),
    dailyInbound: z.natural().min(1).default(200),
    dailyOutbound: z.natural().min(1).default(200),
    mediaMaxBytes: z.natural().min(1).default(25 * MIB),
    denyToolPrefixes: z.array(z.string()).default([]),
  })
  .default({
    allowlist: [],
    approvalTimeoutMs: 60_000,
    maxApprovalsPerTurn: 3,
    dailyInbound: 200,
    dailyOutbound: 200,
    mediaMaxBytes: 25 * MIB,
    denyToolPrefixes: [],
  })
  .volatile()

const notifySchema = z
  .object({
    onTurnEnd: z.boolean().default(false),
    onError: z.boolean().default(true),
    summaryOnNextInbound: z.boolean().default(true),
    windowMs: z.natural().min(1).default(24 * 60 * 60 * 1000),
    summaryMaxRecords: z.natural().min(1).default(20),
    summaryMaxChars: z.natural().min(1).default(2000),
    quietHours: z.string().default(''),
  })
  .default({
    onTurnEnd: false,
    onError: true,
    summaryOnNextInbound: true,
    windowMs: 24 * 60 * 60 * 1000,
    summaryMaxRecords: 20,
    summaryMaxChars: 2000,
    quietHours: '',
  })
  .volatile()

const logSchema = z
  .object({
    level: z.union(['debug', 'info', 'warn', 'error']).default('info'),
  })
  .default({ level: 'info' })
  .volatile()

/** Cordis Config schema; see the table in docs/001-design.md §12. */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  workspace: z.string().default('').volatile(),
  defaultPreset: z.string().default('weixin').volatile(),
  provider: z.string().default('').volatile(),
  model: z.string().default('').volatile(),
  streaming: streamingSchema,
  flow: flowSchema,
  security: securitySchema,
  notify: notifySchema,
  log: logSchema,
})

/** Unwrap a Cordis volatile reference, leaving ordinary values untouched. */
export function unwrap(value) {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.get === 'function' &&
    typeof value.set !== 'function' &&
    Object.keys(value).length <= 2
  ) {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

function object(value) {
  const raw = unwrap(value)
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

function bool(value, fallback) {
  const raw = unwrap(value)
  return typeof raw === 'boolean' ? raw : fallback
}

function text(value, fallback) {
  const raw = unwrap(value)
  return typeof raw === 'string' ? raw : fallback
}

function integer(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = unwrap(value)
  const number = Number(raw)
  if (!Number.isFinite(number)) return fallback
  const floored = Math.floor(number)
  if (floored < min) return min
  if (floored > max) return max
  return floored
}

function strings(value, fallback = []) {
  const raw = unwrap(value)
  if (!Array.isArray(raw)) return [...fallback]
  return raw.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
}

/**
 * Read the effective config from either a resolved Cordis Config (volatile
 * references), a plain object from tests, or `undefined`.
 *
 * @param {object} [raw]
 * @param {object} [options]
 * @param {string} [options.dshHome]
 * @returns {object}
 */
export function normalizeConfig(raw, options = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const dshHome = resolveDshHome(options.dshHome)
  const workspace = text(source.workspace, '').trim()
  const streaming = object(source.streaming)
  const flow = object(source.flow)
  const security = object(source.security)
  const notify = object(source.notify)
  const log = object(source.log)

  return {
    enabled: bool(source.enabled, true),
    workspace: workspace === '' ? join(dshHome, 'weixin', 'workspace') : workspace,
    defaultPreset: text(source.defaultPreset, 'weixin').trim() || 'weixin',
    provider: text(source.provider, '').trim(),
    model: text(source.model, '').trim(),
    streaming: {
      enabled: bool(streaming.enabled, true),
      minIntervalMs: integer(streaming.minIntervalMs, 2500),
      maxChunksPerTurn: integer(streaming.maxChunksPerTurn, 4, { min: 1 }),
      placeholderAfterMs: integer(streaming.placeholderAfterMs, 4000),
    },
    flow: {
      autoNewIdleDays: integer(flow.autoNewIdleDays, 7, { min: 1 }),
      autoNewTurns: integer(flow.autoNewTurns, 200, { min: 1 }),
      idleDisposeMinutes: integer(flow.idleDisposeMinutes, 30, { min: 1 }),
    },
    security: {
      allowlist: strings(security.allowlist),
      approvalTimeoutMs: integer(security.approvalTimeoutMs, 60_000, { min: 1000 }),
      maxApprovalsPerTurn: integer(security.maxApprovalsPerTurn, 3, { min: 1 }),
      dailyInbound: integer(security.dailyInbound, 200, { min: 1 }),
      dailyOutbound: integer(security.dailyOutbound, 200, { min: 1 }),
      mediaMaxBytes: integer(security.mediaMaxBytes, 25 * MIB, { min: 1 }),
      denyToolPrefixes: strings(security.denyToolPrefixes),
    },
    notify: {
      onTurnEnd: bool(notify.onTurnEnd, false),
      onError: bool(notify.onError, true),
      summaryOnNextInbound: bool(notify.summaryOnNextInbound, true),
      windowMs: integer(notify.windowMs, 24 * 60 * 60 * 1000, { min: 1 }),
      summaryMaxRecords: integer(notify.summaryMaxRecords, 20, { min: 1 }),
      summaryMaxChars: integer(notify.summaryMaxChars, 2000, { min: 1 }),
      quietHours: text(notify.quietHours, ''),
    },
    log: {
      level: ['debug', 'info', 'warn', 'error'].includes(text(log.level, 'info'))
        ? text(log.level, 'info')
        : 'info',
    },
    dshHome,
  }
}
