/**
 * Shared offline test helpers: throwaway DSH_HOME directories and a real
 * EC P-256 device key (the same shape the App generates in HUKS).
 */

import { randomBytes } from 'node:crypto'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * @returns {Promise<{ dir: string, cleanup: () => Promise<void> }>}
 */
export async function makeDshHome() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-harmony-test-'))
  return {
    dir,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

/**
 * A valid device public key: EC P-256 SPKI, base64url.
 * @returns {string}
 */
export function newDevicePublicKey() {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
}

/**
 * An App-generated nonce (design §4.3.1: the plugin only remembers used ones).
 * @returns {string}
 */
export function newNonce() {
  return randomBytes(24).toString('base64url')
}

/**
 * Build a bind payload for a started slot.
 * @param {{ slotId: string, nonce: string, devicePubKey: string, name?: string }} input
 */
export function bindPayload(input) {
  return {
    slotId: input.slotId,
    nonce: input.nonce,
    devicePubKey: input.devicePubKey,
    ...(input.name === undefined ? {} : { name: input.name }),
  }
}
