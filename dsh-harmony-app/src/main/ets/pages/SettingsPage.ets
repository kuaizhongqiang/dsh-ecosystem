/**
 * Settings page (design §4.4, §4.5, §7).
 *
 * Shows the deployment endpoint and the binding prefixes, plus troubleshooting
 * hints for the transport outcomes. "清除本机绑定" only forgets the local cookie
 * and record; the remote slot is replaced by the next scan (no revoke API).
 */

import router from '@ohos.router'
import common from '@ohos.app.ability.common'

import { BindingRecord, BindingStore } from '../storage/binding'
import { SecureStore } from '../storage/secure'
import { Logger } from '../util/redact'

@Entry
@Component
struct SettingsPage {
  @State private baseUrl: string = ''
  @State private slotIdPrefix: string = ''
  @State private sessionId: string = ''
  @State private deviceName: string = ''
  @State private boundAt: string = ''
  @State private hasCookie: boolean = false

  aboutToAppear(): void {
    this.reload()
  }

  private async reload(): Promise<void> {
    try {
      const context = getContext(this) as common.UIAbilityContext
      const bindingStore: BindingStore = new BindingStore()
      await bindingStore.init(context)
      const record: BindingRecord = bindingStore.load()
      this.baseUrl = record.baseUrl
      this.slotIdPrefix = record.slotIdPrefix
      this.sessionId = record.sessionId
      this.deviceName = record.deviceName
      this.boundAt = record.boundAt === 0 ? '—' : new Date(record.boundAt).toISOString()
      const secure: SecureStore = new SecureStore()
      this.hasCookie = (await secure.get('cookie')).length > 0
    } catch (error) {
      Logger.error('settings reload failed: ' + String(error))
    }
  }

  private async clearLocal(): Promise<void> {
    try {
      const context = getContext(this) as common.UIAbilityContext
      const bindingStore: BindingStore = new BindingStore()
      await bindingStore.init(context)
      await bindingStore.clear()
      const secure: SecureStore = new SecureStore()
      await secure.remove('cookie')
      Logger.info('local binding cleared')
      router.replaceUrl({ url: 'pages/PairPage' })
    } catch (error) {
      Logger.error('clear local binding failed: ' + String(error))
    }
  }

  build() {
    Column({ space: 10 }) {
      Text('设置')
        .fontSize(22)
        .fontWeight(FontWeight.Bold)
      Row() {
        Text('部署入口').fontSize(14).layoutWeight(1)
        Text(this.baseUrl.length === 0 ? '未绑定' : this.baseUrl).fontSize(12).fontColor('#666666')
      }.width('100%')
      Row() {
        Text('槽位前缀').fontSize(14).layoutWeight(1)
        Text(this.slotIdPrefix).fontSize(12).fontColor('#666666')
      }.width('100%')
      Row() {
        Text('会话').fontSize(14).layoutWeight(1)
        Text(this.sessionId).fontSize(12).fontColor('#666666')
      }.width('100%')
      Row() {
        Text('设备名').fontSize(14).layoutWeight(1)
        Text(this.deviceName).fontSize(12).fontColor('#666666')
      }.width('100%')
      Row() {
        Text('绑定时间').fontSize(14).layoutWeight(1)
        Text(this.boundAt).fontSize(12).fontColor('#666666')
      }.width('100%')
      Row() {
        Text('会话凭据').fontSize(14).layoutWeight(1)
        Text(this.hasCookie ? '已保存（安全存储）' : '缺失').fontSize(12).fontColor('#666666')
      }.width('100%')
      Text('401：cookie 失效，重新扫码；403：部署侧 trusted-host/反代；409：同一凭据重复占用 WSS。')
        .fontSize(12)
        .fontColor('#999999')
      Button('清除本机绑定')
        .width('100%')
        .onClick(() => {
          this.clearLocal()
        })
      Button('返回')
        .width('100%')
        .onClick(() => {
          router.back()
        })
    }
    .width('100%')
    .height('100%')
    .padding(16)
  }
}
