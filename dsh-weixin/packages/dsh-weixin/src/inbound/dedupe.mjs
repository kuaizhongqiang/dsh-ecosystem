/**
 * Inbound message dedupe (issue #69).
 *
 * get_updates_buf can replay messages after a crash or a lost cursor, so the
 * pipeline also remembers message ids. The store is bounded (oldest ids are
 * evicted) and persisted atomically (tmp + rename, 0600) so the dedupe window
 * survives a process restart. A corrupt/unreadable file falls back to an empty
 * set: replaying a message is preferable to dropping one.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const DEFAULT_MAX_DEDUPE_ENTRIES = 2000

/**
 * @param {object} [options]
 * @param {string | null} [options.file] - persistence path; null = memory only
 * @param {number} [options.maxEntries]
 * @param {(level: string, message: string) => void} [options.log]
 */
export function createDedupeStore(options = {}) {
  const file = typeof options.file === 'string' && options.file !== '' ? options.file : null
  const maxEntries =
    Number.isFinite(options.maxEntries) && options.maxEntries > 0
      ? Math.floor(options.maxEntries)
      : DEFAULT_MAX_DEDUPE_ENTRIES
  const log = typeof options.log === 'function' ? options.log : () => {}

  const order = []
  const seen = new Set()
  let loadPromise = null
  let writeChain = Promise.resolve()

  async function load() {
    if (loadPromise) return loadPromise
    loadPromise = (async () => {
      if (!file) return
      let raw
      try {
        raw = await readFile(file, 'utf8')
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          log('warn', `inbound dedupe store unreadable, starting empty: ${err.code ?? 'error'}`)
        }
        return
      }
      try {
        const data = JSON.parse(raw)
        const ids = Array.isArray(data?.ids) ? data.ids : []
        for (const id of ids) {
          if (typeof id !== 'string' || id === '' || seen.has(id)) continue
          seen.add(id)
          order.push(id)
        }
        trim()
      } catch {
        log('warn', 'inbound dedupe store is corrupt, starting empty')
      }
    })()
    return loadPromise
  }

  function trim() {
    while (order.length > maxEntries) {
      const evicted = order.shift()
      seen.delete(evicted)
    }
  }

  async function persist() {
    if (!file) return
    const payload = JSON.stringify({ version: 1, ids: order })
    const tmp = `${file}.tmp`
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(tmp, payload, { mode: 0o600 })
    await rename(tmp, file)
  }

  function schedulePersist() {
    if (!file) return writeChain
    writeChain = writeChain.then(persist).catch((err) => {
      // Dedupe persistence failure must not fail a delivered message; it can
      // only cause a replay later.
      log('warn', `inbound dedupe persist failed: ${err?.code ?? 'error'}`)
    })
    return writeChain
  }

  return {
    async has(id) {
      if (typeof id !== 'string' || id === '') return false
      await load()
      return seen.has(id)
    },

    async remember(id) {
      if (typeof id !== 'string' || id === '') return
      await load()
      if (seen.has(id)) return
      seen.add(id)
      order.push(id)
      trim()
      await schedulePersist()
    },

    async size() {
      await load()
      return seen.size
    },

    async flush() {
      await schedulePersist()
    },

    async clear() {
      await load()
      seen.clear()
      order.length = 0
      await schedulePersist()
    },
  }
}
