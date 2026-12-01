/**
 * Persistent undelivered queue (issue #71, 001 §5/§10, 003 §5).
 *
 * Failed sends are appended to `$DSH_HOME/weixin/logs/undelivered.jsonl`
 * (0700 directory, 0600 file). On the next start the sender reads this account's
 * records, retries them, and removes each one that succeeds. Records carry the
 * already-built iLink `items`, so resuming is protocol-agnostic.
 */

import { appendFile, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

const MAX_RECORD_LENGTH = 64 * 1024

/**
 * Why a record is waiting.
 *
 * `window-expired` is written by the notify service (#77) before any iLink
 * request: the 24h proactive window was already closed. The sender must not
 * resume such a record on restart (it would bypass the window check); the
 * notify service summarizes and removes it on the owner's next inbound.
 */
export const UNDELIVERED_REASONS = Object.freeze([
  'send-failed',
  'stale-token',
  'window-expired',
])

/** Resolve `$DSH_HOME` the way the rest of the plugin does. */
export function resolveDshHome(value) {
  const configured =
    typeof value === 'string' && value.trim() !== ''
      ? value
      : typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
        ? process.env.DSH_HOME
        : join(homedir(), '.dsh')
  return resolve(configured)
}

/** Default queue file: `$DSH_HOME/weixin/logs/undelivered.jsonl`. */
export function defaultUndeliveredFile(dshHome) {
  return join(resolveDshHome(dshHome), 'weixin', 'logs', 'undelivered.jsonl')
}

/** Trim a record to the fields needed to resend it; never persist log lines. */
function sanitizeRecord(record) {
  if (!record || typeof record !== 'object') return null
  if (typeof record.id !== 'string' || record.id === '') return null
  if (typeof record.accountId !== 'string' || record.accountId === '') return null
  if (typeof record.peer !== 'string' || record.peer === '') return null
  if (typeof record.toUserId !== 'string' || record.toUserId === '') return null
  if (!Array.isArray(record.items) || record.items.length === 0) return null

  const items = record.items.filter((item) => item && typeof item === 'object')
  if (items.length === 0) return null

  return {
    id: record.id,
    accountId: record.accountId,
    peer: record.peer,
    toUserId: record.toUserId,
    items,
    contextToken: typeof record.contextToken === 'string' ? record.contextToken : null,
    clientId: typeof record.clientId === 'string' ? record.clientId : null,
    runId: typeof record.runId === 'string' ? record.runId : null,
    reason: UNDELIVERED_REASONS.includes(record.reason) ? record.reason : 'send-failed',
    attempts:
      Number.isSafeInteger(record.attempts) && record.attempts >= 0 ? record.attempts : 0,
    createdAt: Number.isSafeInteger(record.createdAt) ? record.createdAt : Date.now(),
    lastError:
      record.lastError && typeof record.lastError === 'object'
        ? {
            code: String(record.lastError.code ?? 'UNKNOWN').slice(0, 80),
            message: String(record.lastError.message ?? '').slice(0, MAX_RECORD_LENGTH),
          }
        : null,
  }
}

export class UndeliveredStore {
  /**
   * @param {object} options
   * @param {string} options.file - JSONL path (required).
   * @param {(level: string, message: string, meta?: object) => void} [options.log]
   * @param {number} [options.maxRecords] - keep the newest N on read.
   */
  constructor(options = {}) {
    if (typeof options.file !== 'string' || options.file === '') {
      throw new TypeError('undelivered store requires a file path')
    }
    this.file = resolve(options.file)
    this.log = typeof options.log === 'function' ? options.log : () => {}
    this.maxRecords =
      Number.isSafeInteger(options.maxRecords) && options.maxRecords > 0
        ? options.maxRecords
        : 1000
    this.#chain = Promise.resolve()
  }

  #chain

  /** Append one record (0600 file, 0700 directory). */
  append(record) {
    const sanitized = sanitizeRecord({ id: randomUUID(), createdAt: Date.now(), ...record })
    if (!sanitized) return Promise.reject(new TypeError('invalid undelivered record'))
    return this.#serialize(async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
      await appendFile(this.file, `${JSON.stringify(sanitized)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      await chmod(this.file, 0o600).catch(() => {})
      return { ...sanitized }
    })
  }

  /** Read this file, skipping corrupt lines (they are logged once). */
  readAll() {
    return this.#serialize(async () => this.#readUnsafe())
  }

  /** Remove one record; rewriting is atomic (tmp + rename). */
  remove(id) {
    if (typeof id !== 'string' || id === '') {
      return Promise.reject(new TypeError('remove(id) requires an id'))
    }
    return this.#serialize(async () => {
      const records = await this.#readUnsafe()
      const kept = records.filter((record) => record.id !== id)
      if (kept.length === records.length) return false
      await this.#writeAll(kept)
      return true
    })
  }

  async count() {
    return (await this.readAll()).length
  }

  async list() {
    return this.readAll()
  }

  #serialize(operation) {
    const run = this.#chain.then(operation, operation)
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async #readUnsafe() {
    let raw
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return []
      this.log('warn', 'weixin undelivered queue unreadable', { code: err?.code ?? 'error' })
      return []
    }
    if (raw.trim() === '') return []

    const records = []
    let corrupt = 0
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        corrupt += 1
        continue
      }
      const record = sanitizeRecord(parsed)
      if (record) records.push(record)
      else corrupt += 1
    }
    if (corrupt > 0) {
      this.log('warn', 'weixin undelivered queue has corrupt lines', { corrupt })
    }
    return records.slice(-this.maxRecords)
  }

  async #writeAll(records) {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    const body = records.map((record) => JSON.stringify(record)).join('\n')
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(tmp, body === '' ? '' : `${body}\n`, { encoding: 'utf8', mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => {})
    await rename(tmp, this.file)
  }
}

export function createUndeliveredStore(options) {
  return new UndeliveredStore(options)
}
