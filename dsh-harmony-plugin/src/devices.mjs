/**
 * Single-slot device store.
 *
 * Three files under `$DSH_HOME/harmony/` (0600, atomic write):
 *
 *   pair-state.json  the active pairing slot: `waiting|binding|bound|replaced|failed`
 *   binding.json     the one bound device (replaced on the next successful scan)
 *   state.json       the session mapping and the last replacement audit
 *
 * The store never keeps a cookie, a launch token or the QR URL; `devicePubKey`
 * is a **public** key and is the only identity material persisted. Every value
 * handed to tools/logs goes through `redacted()` (prefixes only).
 */

import { createHash } from 'node:crypto'

import {
  harmonyFile,
  prefixOf,
  readJson,
  removeFile,
  writeJsonAtomic,
} from './paths.mjs'

export const PAIR_STATE_VERSION = 3
export const BINDING_VERSION = 1
export const STATE_VERSION = 1

/** Pairing state machine states (design §4.3). */
export const PAIR_STATUS = Object.freeze({
  WAITING: 'waiting',
  BINDING: 'binding',
  BOUND: 'bound',
  REPLACED: 'replaced',
  FAILED: 'failed',
})

const PAIR_STATUSES = new Set(Object.values(PAIR_STATUS))

/**
 * `sha256(slotId + deviceId)` per design §4.3.2; the device id falls back to
 * the public key when the App omits it (older bind payloads).
 * @param {string} slotId
 * @param {string} deviceId
 * @returns {string} hex digest
 */
export function deviceKeyOf(slotId, deviceId) {
  return createHash('sha256').update(`${slotId}\u0000${deviceId}`, 'utf8').digest('hex')
}

/**
 * Build the store. All methods are async and safe to call before `load()`.
 *
 * @param {object} [options]
 * @param {string} [options.dshHome]
 * @param {() => number} [options.now]
 * @param {(level: string, message: string, meta?: object) => void} [options.log]
 */
export function createDeviceStore(options = {}) {
  const dshHome = options.dshHome
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const log = typeof options.log === 'function' ? options.log : () => {}

  const files = {
    pairState: harmonyFile(dshHome, 'pairState'),
    binding: harmonyFile(dshHome, 'binding'),
    state: harmonyFile(dshHome, 'state'),
  }

  let pairState = null
  let binding = null
  let state = null
  let loaded = false

  function normalizePairState(raw) {
    if (raw === null || typeof raw !== 'object') return null
    const status = PAIR_STATUSES.has(raw.status) ? raw.status : PAIR_STATUS.WAITING
    return {
      version: PAIR_STATE_VERSION,
      slotId: typeof raw.slotId === 'string' ? raw.slotId : '',
      // Readable pairing code for the no-camera path (design §4.2.1); cleared when the slot
      // stops waiting so a bound slot never carries a usable code.
      ...(typeof raw.pairCode === 'string' && raw.pairCode !== '' && status === PAIR_STATUS.WAITING
        ? { pairCode: raw.pairCode }
        : {}),
      pluginPubKey: typeof raw.pluginPubKey === 'string' ? raw.pluginPubKey : '',
      usedNonces: Array.isArray(raw.usedNonces)
        ? raw.usedNonces.filter((entry) => typeof entry === 'string').slice(-20)
        : [],
      status,
      name: typeof raw.name === 'string' ? raw.name : '',
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
      deviceKey: typeof raw.deviceKey === 'string' ? raw.deviceKey : '',
      createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now(),
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : now(),
      ...(typeof raw.reason === 'string' && raw.reason !== '' ? { reason: raw.reason } : {}),
      ...(typeof raw.replacedDeviceKeyPrefix === 'string' && raw.replacedDeviceKeyPrefix !== ''
        ? { replacedDeviceKeyPrefix: raw.replacedDeviceKeyPrefix }
        : {}),
    }
  }

  function normalizeBinding(raw) {
    if (raw === null || typeof raw !== 'object') return null
    if (typeof raw.slotId !== 'string' || raw.slotId === '') return null
    return {
      version: BINDING_VERSION,
      slotId: raw.slotId,
      deviceKey: typeof raw.deviceKey === 'string' ? raw.deviceKey : '',
      devicePubKey: typeof raw.devicePubKey === 'string' ? raw.devicePubKey : '',
      name: typeof raw.name === 'string' ? raw.name : '',
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
      status: raw.status === PAIR_STATUS.REPLACED ? PAIR_STATUS.REPLACED : PAIR_STATUS.BOUND,
      boundAt: Number.isFinite(raw.boundAt) ? raw.boundAt : now(),
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : now(),
    }
  }

  function normalizeState(raw) {
    if (raw === null || typeof raw !== 'object') return null
    return {
      version: STATE_VERSION,
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
      slotIdPrefix: typeof raw.slotIdPrefix === 'string' ? raw.slotIdPrefix : '',
      deviceKeyPrefix: typeof raw.deviceKeyPrefix === 'string' ? raw.deviceKeyPrefix : '',
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : now(),
      ...(Number.isFinite(raw.replacedAt) ? { replacedAt: raw.replacedAt } : {}),
    }
  }

  async function load() {
    if (loaded) return { pairState, binding, state }
    pairState = normalizePairState(await readJson(files.pairState, null))
    binding = normalizeBinding(await readJson(files.binding, null))
    state = normalizeState(await readJson(files.state, null))
    loaded = true
    return { pairState, binding, state }
  }

  async function savePairState(next) {
    const normalized = normalizePairState({ ...next, updatedAt: now() })
    await writeJsonAtomic(files.pairState, normalized)
    pairState = normalized
    return normalized
  }

  async function saveBinding(next) {
    const normalized = normalizeBinding({ ...next, updatedAt: now() })
    await writeJsonAtomic(files.binding, normalized)
    binding = normalized
    return normalized
  }

  async function saveState(next) {
    const normalized = normalizeState({ ...next, updatedAt: now() })
    await writeJsonAtomic(files.state, normalized)
    state = normalized
    return normalized
  }

  async function clearBinding() {
    const removed = await removeFile(files.binding)
    binding = null
    return removed
  }

  /**
   * Credential-free view for status tools, the connector card and the CLI.
   * Only prefixes and ids that already appear in issue evidence.
   */
  async function redacted() {
    await load()
    return {
      bound: binding !== null && binding.status === PAIR_STATUS.BOUND,
      status: pairState?.status ?? PAIR_STATUS.WAITING,
      // The readable pairing code is meant to be shown (Plugins page / CLI) while the slot
      // waits for its first device; it stops being part of the view once bound (design §4.2.1).
      ...(pairState !== null && pairState.status === PAIR_STATUS.WAITING && typeof pairState.pairCode === 'string' && pairState.pairCode !== ''
        ? { pairCode: pairState.pairCode }
        : {}),
      slotIdPrefix: prefixOf(pairState?.slotId ?? ''),
      deviceKeyPrefix: prefixOf(binding?.deviceKey ?? pairState?.deviceKey ?? ''),
      devicePubKeyPrefix: prefixOf(binding?.devicePubKey ?? '', 12),
      name: binding?.name ?? pairState?.name ?? '',
      sessionId: binding?.sessionId ?? state?.sessionId ?? pairState?.sessionId ?? '',
      updatedAt: pairState?.updatedAt ?? binding?.updatedAt ?? null,
      ...(pairState?.reason ? { reason: pairState.reason } : {}),
      ...(pairState?.replacedDeviceKeyPrefix
        ? { replacedDeviceKeyPrefix: pairState.replacedDeviceKeyPrefix }
        : {}),
    }
  }

  /** Invalidate the cache so a CLI process sees a write from the plugin. */
  function invalidate() {
    loaded = false
    pairState = null
    binding = null
    state = null
  }

  log('debug', 'harmony device store ready', { dir: harmonyFile(dshHome, 'binding') })

  return {
    files,
    load,
    invalidate,
    getPairState: () => pairState,
    getBinding: () => binding,
    getState: () => state,
    savePairState,
    saveBinding,
    saveState,
    clearBinding,
    redacted,
  }
}
