/**
 * Session list (design §5.3).
 *
 * `session/list` over the authenticated HTTP carrier. Tapping a row opens the
 * chat page; settings expose the binding state and the local-only reset.
 */

import router from '@ohos.router'
import common from '@ohos.app.ability.common'

import { SessionListValue, SessionSummary } from '../transport/contracts'
import { RpcClient } from '../transport/rpc'
import { BindingStore } from '../storage/binding'
import { SecureStore } from '../storage/secure'
import { Logger } from '../util/redact'

class EmptyRequest {
}

class ChatParams {
  sessionId: string = ''
}

@Entry
@Component
struct SessionListPage {
  @State private sessions: SessionSummary[] = []
  @State private loading: boolean = true
  @State private error: string = ''
  @State private baseUrl: string = ''

  aboutToAppear(): void {
    this.reload()
  }

  private async reload(): Promise<void> {
    this.loading = true
    this.error = ''
    try {
      const context = getContext(this) as common.UIAbilityContext
      const bindingStore: BindingStore = new BindingStore()
      await bindingStore.init(context)
      const record = bindingStore.load()
      this.baseUrl = record.baseUrl
      const secure: SecureStore = new SecureStore()
      const cookie: string = await secure.get('cookie')
      if (record.baseUrl.length === 0 || cookie.length === 0) {
        router.replaceUrl({ url: 'pages/PairPage' })
        return
      }
      const rpc: RpcClient = new RpcClient(record.baseUrl, cookie)
      const args: Object[] = [new EmptyRequest()]
      const result = await rpc.call('session', 'list', args)
      if (!result.ok) {
        this.error = result.error.message
        this.loading = false
        return
      }
      const value: SessionListValue = JSON.parse(result.valueJson) as SessionListValue
      this.sessions = value.items
      this.loading = false
    } catch (error) {
      Logger.error('session list failed: ' + String(error))
      this.error = '读取会话失败。'
      this.loading = false
    }
  }

  private openChat(sessionId: string): void {
    const params: ChatParams = new ChatParams()
    params.sessionId = sessionId
    router.pushUrl({ url: 'pages/ChatPage', params: params })
  }

  build() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Text('会话')
          .fontSize(22)
          .fontWeight(FontWeight.Bold)
          .layoutWeight(1)
        Button('刷新')
          .onClick(() => {
            this.reload()
          })
        Button('设置')
          .onClick(() => {
            router.pushUrl({ url: 'pages/SettingsPage' })
          })
      }
      .width('100%')

      if (this.loading) {
        LoadingProgress()
          .width(48)
          .height(48)
      } else if (this.error.length > 0) {
        Text(this.error)
          .fontSize(14)
          .fontColor('#cc0000')
        Button('重试')
          .onClick(() => {
            this.reload()
          })
      } else if (this.sessions.length === 0) {
        Text('还没有会话。')
          .fontSize(14)
          .fontColor('#666666')
      } else {
        List({ space: 4 }) {
          ForEach(this.sessions, (item: SessionSummary) => {
            ListItem() {
              Column({ space: 4 }) {
                Text(item.sessionId)
                  .fontSize(16)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                Text(item.running ? '运行中' : '空闲')
                  .fontSize(12)
                  .fontColor('#999999')
              }
              .alignItems(HorizontalAlign.Start)
              .padding(12)
              .width('100%')
            }
            .onClick(() => {
              this.openChat(item.sessionId)
            })
          }, (item: SessionSummary) => item.sessionId)
        }
        .layoutWeight(1)
        .width('100%')
      }
    }
    .width('100%')
    .height('100%')
    .padding(16)
  }
}
