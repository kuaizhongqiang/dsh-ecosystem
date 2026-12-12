/**
 * Device identity (design §4.3.2).
 *
 * The app generates one stable `deviceId` and one EC P-256 key pair. Only the
 * public half travels in the binding message (as base64url SPKI, the shape the
 * plugin validates); the private half stays in the Asset Store for the future
 * message-signing work. MVP pairing does not encrypt chat content.
 */

import { cryptoFramework } from '@kit.CryptoArchitectureKit'
import util from '@ohos.util'

import { Logger } from '../util/redact'
import { SecureStore } from '../storage/secure'

/** Public identity material handed to the plugin. */
export interface DeviceIdentity {
  deviceId: string
  devicePubKey: string
}

const ALIAS_DEVICE_ID: string = 'deviceId'
const ALIAS_PUB_KEY: string = 'devicePubKey'
const ALIAS_PRIV_KEY: string = 'devicePriv'

function toBase64Url(bytes: Uint8Array): string {
  const helper: util.Base64Helper = new util.Base64Helper()
  const base64: string = helper.encodeToStringSync(bytes)
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * Read the identity, generating it on first use.
 * @param secure - secure store.
 * @returns the stable device identity.
 */
export async function ensureDeviceIdentity(secure: SecureStore): Promise<DeviceIdentity> {
  const existingId: string = await secure.get(ALIAS_DEVICE_ID)
  const existingPub: string = await secure.get(ALIAS_PUB_KEY)
  if (existingId.length > 0 && existingPub.length > 0) {
    const identity: DeviceIdentity = { deviceId: existingId, devicePubKey: existingPub }
    return identity
  }
  const generator: cryptoFramework.AsyKeyGenerator = cryptoFramework.createAsyKeyGenerator('ECC256')
  const keyPair: cryptoFramework.KeyPair = await generator.generateKeyPair()
  const publicDer: Uint8Array = keyPair.pubKey.getEncoded().data
  const privateDer: Uint8Array = keyPair.priKey.getEncoded().data
  const deviceId: string = util.generateRandomUUID(true)
  const devicePubKey: string = toBase64Url(publicDer)
  await secure.put(ALIAS_DEVICE_ID, deviceId)
  await secure.put(ALIAS_PUB_KEY, devicePubKey)
  await secure.put(ALIAS_PRIV_KEY, toBase64Url(privateDer))
  Logger.info('device identity created')
  const identity: DeviceIdentity = { deviceId: deviceId, devicePubKey: devicePubKey }
  return identity
}

/**
 * Mint one App-side nonce for a binding message (the plugin only remembers
 * used ones; there is no server-issued nonce).
 * @returns 32 hex characters.
 */
export function newNonce(): string {
  return util.generateRandomUUID(true).replace(/-/g, '')
}
