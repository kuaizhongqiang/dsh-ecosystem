/**
 * Non-secret binding state (design §4.3.2, §4.5).
 *
 * Preferences hold the deployment base URL, the slot prefix, the session id,
 * the device id and the display name. The cookie and the device private key
 * are in the Asset Store (`storage/secure.ets`); this file never sees them.
 */

import { preferences } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'

/** Persisted binding snapshot. */
export interface BindingRecord {
  baseUrl: string
  slotId: string
  slotIdPrefix: string
  sessionId: string
  deviceId: string
  deviceName: string
  pluginPubKeyPrefix: string
  boundAt: number
}

/**
 * @returns an empty binding record.
 */
export function emptyBinding(): BindingRecord {
  const record: BindingRecord = {
    baseUrl: '',
    slotId: '',
    slotIdPrefix: '',
    sessionId: '',
    deviceId: '',
    deviceName: '',
    pluginPubKeyPrefix: '',
    boundAt: 0,
  }
  return record
}

/** Preferences-backed binding store. */
export class BindingStore {
  private store: preferences.Preferences | null = null
  private readonly storeName: string = 'dsh_harmony'

  /**
   * Open (or create) the preferences file.
   * @param context - ability context.
   */
  async init(context: common.UIAbilityContext): Promise<void> {
    const options: preferences.Options = { name: this.storeName }
    this.store = await preferences.getPreferences(context, options)
  }

  private required(): preferences.Preferences {
    const store: preferences.Preferences | null = this.store
    if (store === null) {
      throw new Error('BindingStore is not initialised')
    }
    return store
  }

  /** @returns the stored binding (empty fields when unbound). */
  load(): BindingRecord {
    const store: preferences.Preferences = this.required()
    const record: BindingRecord = {
      baseUrl: store.getSync('baseUrl', '') as string,
      slotId: store.getSync('slotId', '') as string,
      slotIdPrefix: store.getSync('slotIdPrefix', '') as string,
      sessionId: store.getSync('sessionId', '') as string,
      deviceId: store.getSync('deviceId', '') as string,
      deviceName: store.getSync('deviceName', '') as string,
      pluginPubKeyPrefix: store.getSync('pluginPubKeyPrefix', '') as string,
      boundAt: store.getSync('boundAt', 0) as number,
    }
    return record
  }

  /**
   * Persist one binding snapshot.
   * @param record - the snapshot to store.
   */
  async save(record: BindingRecord): Promise<void> {
    const store: preferences.Preferences = this.required()
    store.putSync('baseUrl', record.baseUrl)
    store.putSync('slotId', record.slotId)
    store.putSync('slotIdPrefix', record.slotIdPrefix)
    store.putSync('sessionId', record.sessionId)
    store.putSync('deviceId', record.deviceId)
    store.putSync('deviceName', record.deviceName)
    store.putSync('pluginPubKeyPrefix', record.pluginPubKeyPrefix)
    store.putSync('boundAt', record.boundAt)
    await store.flush()
  }

  /** Clear every local binding field. */
  async clear(): Promise<void> {
    const store: preferences.Preferences = this.required()
    await store.clear()
    await store.flush()
  }
}
