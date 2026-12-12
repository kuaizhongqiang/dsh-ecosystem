/**
 * Filesystem conventions for the Harmony plugin.
 *
 * Runtime state lives under `$DSH_HOME/harmony/` (directory 0700, JSON files
 * 0600) exactly like the other dsh connectors. Nothing here stores a cookie,
 * a QR URL or a launch token: `binding.json` keeps the slot id, the device key
 * hash, the device **public** key and the session id only.
 *
 * Windows has no POSIX mode bits; the chmod calls are best-effort there and
 * the NTFS default ACL of the user profile applies.
 */

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Directory name under `$DSH_HOME`. */
export const HARMONY_DIR_NAME = 'harmony'

/** Runtime files written by this plugin. */
export const HARMONY_FILES = Object.freeze({
  pairState: 'pair-state.json',
  binding: 'binding.json',
  state: 'state.json',
})

/**
 * Resolve the dsh home: explicit argument, then `DSH_HOME`, then `~/.dsh`.
 * @param {string} [explicit]
 * @returns {string}
 */
export function resolveDshHome(explicit) {
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.trim() !== '') return env
  return join(homedir(), '.dsh')
}

/**
 * Absolute `$DSH_HOME/harmony` directory.
 * @param {string} [dshHome]
 * @returns {string}
 */
export function harmonyDir(dshHome) {
  return join(resolveDshHome(dshHome), HARMONY_DIR_NAME)
}

/**
 * Absolute path of one runtime file.
 * @param {string} [dshHome]
 * @param {'pairState'|'binding'|'state'} key
 * @returns {string}
 */
export function harmonyFile(dshHome, key) {
  const name = HARMONY_FILES[key]
  if (name === undefined) throw new TypeError(`unknown harmony file: ${String(key)}`)
  return join(harmonyDir(dshHome), name)
}

/**
 * Create `$DSH_HOME/harmony` with the 0700 mode when the platform supports it.
 * @param {string} [dshHome]
 * @returns {Promise<string>} the directory path
 */
export async function ensureHarmonyDir(dshHome) {
  const dir = harmonyDir(dshHome)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => {})
  return dir
}

/**
 * Read one JSON file; any read/parse failure yields the fallback.
 * @param {string} file
 * @param {unknown} [fallback]
 * @returns {Promise<any>}
 */
export async function readJson(file, fallback = null) {
  try {
    const text = await readFile(file, 'utf8')
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/**
 * Atomically replace one JSON file: write a sibling temp file, chmod it, then
 * rename over the target. A crash can leave a temp file but never a partial
 * `binding.json`.
 * @param {string} file
 * @param {unknown} value
 * @param {{ mode?: number }} [options]
 * @returns {Promise<string>} the file path
 */
export async function writeJsonAtomic(file, value, options = {}) {
  const mode = options.mode ?? 0o600
  const dir = dirname(file)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => {})
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const body = `${JSON.stringify(value, null, 2)}\n`
  try {
    await writeFile(tmp, body, { encoding: 'utf8', mode })
    await chmod(tmp, mode).catch(() => {})
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  await chmod(file, mode).catch(() => {})
  return file
}

/**
 * Remove a runtime file when present.
 * @param {string} file
 * @returns {Promise<boolean>} whether a file was removed
 */
export async function removeFile(file) {
  try {
    await rm(file, { force: false })
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

/**
 * Short, non-reversible display prefix for ids that appear in logs, tools and
 * issues (`slotIdPrefix`, `deviceKeyPrefix`). Never enough to rebuild the id.
 * @param {unknown} value
 * @param {number} [length]
 * @returns {string}
 */
export function prefixOf(value, length = 8) {
  if (typeof value !== 'string' || value === '') return ''
  return value.slice(0, Math.max(1, Math.min(length, value.length)))
}
