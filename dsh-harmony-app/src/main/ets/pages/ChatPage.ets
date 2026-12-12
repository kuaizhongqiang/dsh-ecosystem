/**
 * Chat page (design §5.3).
 *
 * One text prompt per turn through `session/prompt`; the stream is subscribed
 * with `session/follow` over the mux. Frame shapes beyond `item/end/error` are
 * confirmed against a live instance in P0/P2 (see issue #106); until then the
 * page extracts assistant text parts heuristically and shows the raw tail when
 * it cannot.
 *
 * A failed send stays in a local outbox and can be replayed; the outbox is not
 * durable across process death yet.
 */

import router from '@ohos.router'
import common from '@ohos.app.ability.common'

import { MuxConnection, MuxHandlers } from '../transport/mux'
import { RpcClient } from '../transport/rpc'
import { Backoff } from '../transport/reconnect'
import { BindingStore } from '../storage/binding'
import { SecureStore } from '../storage/secure'
import { Logger, redact } from '../util/redact'

interface PromptPart {
  type: string
  text: string
}

interface PromptRequest {
  requestId: string
  sessionId: string
  mode: string
  content: PromptPart[]
  clientTimeZone?: string
}

interface FollowAddress {
  sessionId: string
}

interface FollowRequest {
  address: FollowAddress
  maxMessages?: number
  assistantStream?: boolean
}

class ChatParams {
  sessionId: string = ''
}

const STREAM_ID_SUFFIX: string = '-follow'

@Entry
@Component
struct ChatPage {
  @State private messages: string[] = []
  @State private streamText: string = ''
  @State private inputText: string = ''
  @State private status: string = ''
  @State private pending: string[] = []

  private sessionId: string = ''
  private rpc: RpcClient | null = null
  private mux: MuxConnection | null = null
  private backoff: Backoff = new Backoff()
  private connected: boolean = false

  aboutToAppear(): void {
    const params = router.getParams() as ChatParams
    this.sessionId = params.sessionId
    this.init()
  }

  aboutToDisappear(): void {
    const mux = this.mux
    if (mux !== null) {
      mux.close()
    }
    this.mux = null
  }

  private async init(): Promise<void> {
    try {
      const context = getContext(this) as common.UIAbilityContext
      const bindingStore: BindingStore = new BindingStore()
      await bindingStore.init(context)
      const record = bindingStore.load()
      const secure: SecureStore = new SecureStore()
      const cookie: string = await secure.get('cookie')
      if (record.baseUrl.length === 0 || cookie.length === 0) {
        router.replaceUrl({ url: 'pages/PairPage' })
        return
      }
      this.rpc = new RpcClient(record.baseUrl, cookie)
      const handlers: MuxHandlers = {
        onItem: (streamId: string, valueJson: string) => {
          this.onStreamItem(valueJson)
        },
        onEnd: (streamId: string) => {
          this.status = '本轮输出结束。'
        },
        onError: (streamId: string, message: string) => {
          this.status = '流错误：' + redact(message)
        },
        onClosed: (code: number, reason: string) => {
          this.connected = false
          this.status = '连接关闭（' + code.toString() + '）'
        },
      }
      this.connectMux(record.baseUrl, cookie, handlers)
    } catch (error) {
      Logger.error('chat init failed: ' + String(error))
      this.status = '初始化失败。'
    }
  }

  private async connectMux(baseUrl: string, cookie: string, handlers: MuxHandlers): Promise<void> {
    const mux: MuxConnection = new MuxConnection()
    this.mux = mux
    const opened: boolean = await mux.connect(baseUrl, cookie, handlers)
    this.connected = opened
    if (!opened) {
      const delay: number = this.backoff.next()
      this.status = '连接失败，' + (delay / 1000).toString() + ' 秒后重试。'
      setTimeout(() => {
        this.connectMux(baseUrl, cookie, handlers)
      }, delay)
      return
    }
    this.backoff.reset()
    this.subscribeFollow()
  }

  private subscribeFollow(): void {
    const mux = this.mux
    if (mux === null || !mux.isOpen()) {
      return
    }
    const address: FollowAddress = { sessionId: this.sessionId }
    const request: FollowRequest = { address: address, maxMessages: 40, assistantStream: true }
    const args: Object[] = [request]
    mux.open(this.sessionId + STREAM_ID_SUFFIX, 'session/follow', args)
  }

  private onStreamItem(valueJson: string): void {
    const match = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(valueJson)
    if (match !== null && match.length > 1) {
      let text: string = match[1]
      text = text.replace(/\\n/g, '\n').replace(/\\"/g, '"')
      this.streamText = this.streamText + text
    }
  }

  private async send(): Promise<void> {
    const text: string = this.inputText.trim()
    if (text.length === 0) {
      return
    }
    const rpc = this.rpc
    if (rpc === null) {
      this.status = '尚未连接。'
      return
    }
    this.inputText = ''
    this.messages.push('我：' + text)
    this.streamText = ''
    const part: PromptPart = { type: 'text', text: text }
    const request: PromptRequest = {
      requestId: Date.now().toString(),
      sessionId: this.sessionId,
      mode: 'queue',
      content: [part],
      clientTimeZone: 'Asia/Shanghai',
    }
    const args: Object[] = [request]
    const result = await rpc.call('session', 'prompt', args)
    if (result.ok) {
      this.status = '已发送。'
      return
    }
    this.pending.push(text)
    this.status = '发送失败（' + result.error.code + '），已放入待发箱。'
    const mux = this.mux
    if (mux !== null) {
      mux.close()
    }
  }

  private async retryPending(): Promise<void> {
    if (this.pending.length === 0) {
      return
    }
    const text: string | undefined = this.pending.shift()
    if (text === undefined) {
      return
    }
    this.inputText = text
    await this.send()
  }

  build() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Button('返回')
          .onClick(() => {
            router.back()
          })
        Text(this.sessionId)
          .fontSize(14)
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Button(this.connected ? '已连接' : '重连')
          .onClick(() => {
            this.subscribeFollow()
          })
      }
      .width('100%')

      if (this.status.length > 0) {
        Text(this.status)
          .fontSize(12)
          .fontColor('#666666')
          .width('100%')
      }

      List({ space: 6 }) {
        ForEach(this.messages, (item: string, index: number) => {
          ListItem() {
            Text(item)
              .fontSize(15)
              .padding(8)
              .width('100%')
          }
        }, (item: string, index: number) => index.toString())
      }
      .layoutWeight(1)
      .width('100%')

      if (this.streamText.length > 0) {
        Text('助手：' + this.streamText)
          .fontSize(15)
          .padding(8)
          .width('100%')
      }

      Row({ space: 8 }) {
        TextInput({ placeholder: '输入消息…', text: this.inputText })
          .layoutWeight(1)
          .onChange((value: string) => {
            this.inputText = value
          })
        Button('发送')
          .onClick(() => {
            this.send()
          })
      }
      .width('100%')

      if (this.pending.length > 0) {
        Button('重发待发箱（' + this.pending.length.toString() + '）')
          .width('100%')
          .onClick(() => {
            this.retryPending()
          })
      }
    }
    .width('100%')
    .height('100%')
    .padding(16)
  }
}
