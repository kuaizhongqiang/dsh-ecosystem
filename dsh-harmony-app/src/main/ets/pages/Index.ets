/**
 * Shell entry: route to the session list when a local binding and cookie
 * exist, otherwise to the pairing page.
 */

import router from '@ohos.router'
import common from '@ohos.app.ability.common'

import { BindingStore } from '../storage/binding'
import { SecureStore } from '../storage/secure'
import { Logger } from '../util/redact'

@Entry
@Component
struct Index {
  @State private message: string = '正在加载绑定状态…'

  aboutToAppear(): void {
    this.route()
  }

  private async route(): Promise<void> {
    try {
      const context = getContext(this) as common.UIAbilityContext
      const bindingStore: BindingStore = new BindingStore()
      await bindingStore.init(context)
      const record = bindingStore.load()
      const secure: SecureStore = new SecureStore()
      const cookie: string = await secure.get('cookie')
      if (record.sessionId.length > 0 && cookie.length > 0 && record.baseUrl.length > 0) {
        router.replaceUrl({ url: 'pages/SessionListPage' })
      } else {
        router.replaceUrl({ url: 'pages/PairPage' })
      }
    } catch (error) {
      Logger.error('routing failed: ' + String(error))
      this.message = '初始化失败，请在设置中重新绑定。'
    }
  }

  build() {
    Column({ space: 12 }) {
      Text('dsh-harmony')
        .fontSize(24)
        .fontWeight(FontWeight.Bold)
      Text(this.message)
        .fontSize(14)
        .fontColor('#666666')
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
  }
}
