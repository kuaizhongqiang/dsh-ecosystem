/**
 * Persistent peer → session mapping for the Weixin session bridge (issue #70).
 *
 * The file holds mapping/cursor data only: no message bodies, attachment
 * paths, or credentials. Writes are atomic (tmp + rename), 0600 for the file
 * and 0700 for its directory. A corrupt/unreadable file is logged and treated
 * as empty — a fresh session is preferable to a bridge that refuses to start.
 */

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

export const STATE_VERSION = 1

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

/** Default mapping file under `$DSH_HOME/weixin/state.json`. */
export function defaultStateFile(dshHome) {
  return join(resolveDshHome(dshHome), 'weixin', 'state.json')
}

/** Whitelist persisted fields: this is the only place a message body could leak. */
function sanitizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  if (typeof entry.sessionId !== 'string' || entry.sessionId === '') return null
  const sanitized = {
    sessionId: entry.sessionId,
    generation:
      Number.isSafeInteger(entry.generation) && entry.generation >= 0 ? entry.generation : 0,
    presetId: typeof entry.presetId === 'string' && entry.presetId !== '' ? entry.presetId : null,
    cwd: typeof entry.cwd === 'string' && entry.cwd !== '' ? entry.cwd : null,
    model: typeof entry.model === 'string' && entry.model !== '' ? entry.model : null,
    createdAt: Number.isSafeInteger(entry.createdAt) ? entry.createdAt : 0,
    lastActiveAt: Number.isSafeInteger(entry.lastActiveAt) ? entry.lastActiveAt : 0,
    turns: Number.isSafeInteger(entry.turns) && entry.turns >= 0 ? entry.turns : 0,
    title: typeof entry.title === 'string' ? entry.title.slice(0, 200) : null,
  }
  // Reserved by /new or auto-new: the session id exists but no Agent has been
  // created for it yet, so the next deliver must create instead of resume.
  if (entry.pending === true) sanitized.pending = true
  // Preset the currently mapped session records; kept apart from `presetId`
  // (the peer's choice for the next session) so a resume cannot revert it
  // (issue #93).
  if (typeof entry.sessionPreset === 'string' && entry.sessionPreset !== '') {
    sanitized.sessionPreset = entry.sessionPreset
  }
  return sanitized
}

export class PeerStateStore {
  /**
   * @param {object} [options]
   * @param {string | null} [options.file] - mapping path; null = memory only.
   * @param {(level: string, message: string) => void} [options.log]
   */
  constructor(options = {}) {
    this.file =
      typeof options.file === 'string' && options.file !== '' ? resolve(options.file) : null
    this.log = typeof options.log === 'function' ? options.log : () => {}
    /** @type {Map<string, object>} */
    this.peers = new Map()
    this.loadPromise = null
    this.writeChain = Promise.resolve()
    this.lastError = null
  }

  async load() {
    if (this.loadPromise) return this.loadPromise
    this.loadPromise = (async () => {
      if (!this.file) return
      let raw
      try {
        raw = await readFile(this.file, 'utf8')
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          this.log('warn', `weixin state unreadable, starting empty: ${err.code ?? 'error'}`)
        }
        return
      }
      try {
        const data = JSON.parse(raw)
        const peers = data?.peers
        if (!peers || typeof peers !== 'object' || Array.isArray(peers)) return
        for (const [key, value] of Object.entries(peers)) {
          if (typeof key !== 'string' || key === '') continue
          const entry = sanitizeEntry(value)
          if (entry) this.peers.set(key, entry)
        }
      } catch {
        this.log('warn', 'weixin state is corrupt, starting empty')
      }
    })()
    return this.loadPromise
  }

  async get(key) {
    await this.load()
    const entry = this.peers.get(key)
    return entry ? { ...entry } : null
  }

  async set(key, entry) {
    await this.load()
    const sanitized = sanitizeEntry(entry)
    if (!sanitized) throw new TypeError(`invalid state entry for peer ${String(key)}`)
    this.peers.set(key, sanitized)
    await this.#schedulePersist()
    return { ...sanitized }
  }

  async delete(key) {
    await this.load()
    const deleted = this.peers.delete(key)
    if (deleted) await this.#schedulePersist()
    return deleted
  }

  async entries() {
    await this.load()
    return [...this.peers.entries()].map(([key, value]) => [key, { ...value }])
  }

  async flush() {
    await this.load()
    await this.#schedulePersist()
  }

  #schedulePersist() {
    if (!this.file) return this.writeChain
    this.writeChain = this.writeChain.then(() => this.#persist()).catch((err) => {
      // Mapping loss can only cause a new session; it must not fail a
      // message that already reached the agent.
      this.lastError = err
      this.log('warn', `weixin state persist failed: ${err?.code ?? 'error'}`)
    })
    return this.writeChain
  }

  async #persist() {
    if (!this.file) return
    const payload = JSON.stringify({
      version: STATE_VERSION,
      peers: Object.fromEntries(this.peers),
    })
    const dir = dirname(this.file)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp`
    await writeFile(tmp, payload, { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, this.file)
  }
}
