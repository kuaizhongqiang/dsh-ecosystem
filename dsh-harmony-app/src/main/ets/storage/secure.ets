/**
 * Secure secret storage (design §4.5).
 *
 * The dsh session cookie, the Cloudflare-Access style extra header and the
 * device private key live in the Asset Store Kit, not in preferences and never
 * in hilog. `ACCESSIBILITY.DEVICE_FIRST_UNLOCKED` keeps the secret readable
 * while the device is unlocked but before the first unlock after reboot.
 */

import { asset } from '@kit.AssetStoreKit'
import util from '@ohos.util'

import { Logger } from '../util/redact'

export class SecureStore {
  private encode(text: string): Uint8Array {
    return util.TextEncoder.create('utf-8').encodeInto(text)
  }

  private decode(data: Uint8Array): string {
    return util.TextDecoder.create('utf-8').decodeToString(data)
  }

  /**
   * Store or replace one secret.
   * @param alias - logical name (`cookie`, `devicePriv`, …).
   * @param secret - plaintext secret.
   * @returns whether the write succeeded.
   */
  async put(alias: string, secret: string): Promise<boolean> {
    const attributes: asset.AssetMap = new Map()
    attributes.set(asset.Tag.SECRET, this.encode(secret))
    attributes.set(asset.Tag.ALIAS, this.encode(alias))
    attributes.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED)
    try {
      await asset.add(attributes)
      return true
    } catch (error) {
      // A duplicate alias is expected on rebind; replace it.
      await this.remove(alias)
      try {
        await asset.add(attributes)
        return true
      } catch (second) {
        Logger.warn('secure store write failed for ' + alias)
        return false
      }
    }
  }

  /**
   * Read one secret.
   * @param alias - logical name.
   * @returns the secret, or an empty string when absent.
   */
  async get(alias: string): Promise<string> {
    const query: asset.AssetMap = new Map()
    query.set(asset.Tag.ALIAS, this.encode(alias))
    query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL)
    try {
      const rows: Array<asset.AssetMap> = await asset.query(query)
      if (rows.length === 0) {
        return ''
      }
      const value: asset.Value | undefined = rows[0].get(asset.Tag.SECRET)
      if (value === undefined) {
        return ''
      }
      return this.decode(value as Uint8Array)
    } catch (error) {
      return ''
    }
  }

  /**
   * Remove one secret (no-op when absent).
   * @param alias - logical name.
   * @returns whether a record was removed.
   */
  async remove(alias: string): Promise<boolean> {
    const query: asset.AssetMap = new Map()
    query.set(asset.Tag.ALIAS, this.encode(alias))
    try {
      await asset.remove(query)
      return true
    } catch (error) {
      return false
    }
  }
}
