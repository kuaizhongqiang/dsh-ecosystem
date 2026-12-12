/**
 * Pairing page (design §4.2, §4.3.1, §6.1).
 *
 * Flow: parse the pairing link → `GET /?token=` for the persistent cookie →
 * generate/reuse the device identity → `session/create` → send the
 * `DSH_HARMONY_BIND_V1` control message through `session/prompt` → persist the
 * binding locally and switch to the session list.
 *
 * The control message is rejected by the plugin on `agent/pre-step`, so it
 * never appears in the chat transcript and never gets an assistant reply.
 */

import router from '@ohos.router'
import common from '@ohos.app.ability.common'

import { BIND_MARKER, PairLink, SessionCreateValue } from '../transport/contracts'
import { exchangeToken } from '../transport/auth'
import { parsePairLink } from '../transport/pairing'
import { RpcClient } from '../transport/rpc'
import { ensureDeviceIdentity, newNonce } from '../transport/device'
import { BindingRecord, BindingStore } from '../storage/binding'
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

class CreateRequest {
}

@Entry
@Component
struct PairPage {
  @State private link: string = ''
  @State private status: string = '把插件页「鸿蒙」卡片给出的配对链接粘贴到这里。'
  @State private busy: boolean = false

  private async bind(): Promise<void> {
    if (this.busy) {
      return
    }
    this.busy = true
    const parsed: PairLink = parsePairLink(this.link)
    if (!parsed.ok) {
      this.status = '配对链接无效：' + parsed.error
      this.busy = false
      return
    }

    this.status = '正在换取 dsh 会话凭据…'
    const exchanged = await exchangeToken(parsed.baseUrl, parsed.token)
    if (!exchanged.ok) {
      this.status = this.explainExchange(exchanged.error, exchanged.httpStatus)
      this.busy = false
      return
    }

    const secure: SecureStore = new SecureStore()
    await secure.put('cookie', exchanged.cookie)
    const identity = await ensureDeviceIdentity(secure)
    const context = getContext(this) as common.UIAbilityContext
    const bindingStore: BindingStore = new BindingStore()
    await bindingStore.init(context)

    this.status = '正在建立会话…'
    const rpc: RpcClient = new RpcClient(parsed.baseUrl, exchanged.cookie)
    const createArgs: Object[] = [new CreateRequest()]
    const created = await rpc.call('session', 'create', createArgs)
    if (!created.ok) {
      this.status = this.explainRpc(created.error.code, created.error.message)
      this.busy = false
      return
    }
    let createValue: SessionCreateValue
    try {
      createValue = JSON.parse(created.valueJson) as SessionCreateValue
    } catch (error) {
      this.status = '会话创建返回无法解析。'
      this.busy = false
      return
    }

    this.status = '正在提交绑定确认…'
    const nonce: string = newNonce()
    const payloadText: string =
      '{"slotId":"' + parsed.ticket.slotId + '","devicePubKey":"' + identity.devicePubKey +
      '","nonce":"' + nonce + '","name":' + JSON.stringify(this.deviceName()) +
      ',"deviceId":"' + identity.deviceId + '"}'
    const part: PromptPart = { type: 'text', text: BIND_MARKER + '\n' + payloadText }
    const prompt: PromptRequest = {
      requestId: nonce,
      sessionId: createValue.sessionId,
      mode: 'queue',
      content: [part],
      clientTimeZone: 'Asia/Shanghai',
    }
    const promptArgs: Object[] = [prompt]
    const prompted = await rpc.call('session', 'prompt', promptArgs)
    if (!prompted.ok) {
      this.status = this.explainRpc(prompted.error.code, prompted.error.message)
      this.busy = false
      return
    }

    const record: BindingRecord = {
      baseUrl: parsed.baseUrl,
      slotId: parsed.ticket.slotId,
      slotIdPrefix: parsed.ticket.slotId.substring(0, 8),
      sessionId: createValue.sessionId,
      deviceId: identity.deviceId,
      deviceName: this.deviceName(),
      pluginPubKeyPrefix: parsed.ticket.pluginPubKey.substring(0, 12),
      boundAt: Date.now(),
    }
    await bindingStore.save(record)
    Logger.info('binding stored for slot ' + record.slotIdPrefix)
    this.status = '绑定完成。'
    this.busy = false
    router.replaceUrl({ url: 'pages/SessionListPage' })
  }

  private deviceName(): string {
    return 'HarmonyOS'
  }

  private explainExchange(code: string, status: number): string {
    if (code === 'TOKEN_REJECTED') {
      return 'dsh 启动凭据已失效（HTTP 401）：请在插件页重新出码后再扫。'
    }
    if (code === 'TRUST_FENCE') {
      return '部署侧未放行该 Host/Origin（HTTP 403），请检查 trusted-host 与反代。'
    }
    if (code === 'NO_COOKIE') {
      return '握手成功但没有拿到 dsh 会话 cookie，无法继续。'
    }
    return '获取会话凭据失败（' + code + '，HTTP ' + status.toString() + '）。'
  }

  private explainRpc(code: string, message: string): string {
    if (code === 'UNAUTHORIZED') {
      return '会话凭据被拒绝，请重新扫码。'
    }
    if (code === 'TRUST_FENCE') {
      return '部署侧未放行 Origin/Host。'
    }
    if (code === 'DUPLICATE_SOCKET') {
      return '同一凭据已有另一个 WSS 连接占用，稍后重试。'
    }
    return 'RPC 失败：' + redact(code + ' ' + message)
  }

  build() {
    Column({ space: 14 }) {
      Text('配对鸿蒙设备')
        .fontSize(22)
        .fontWeight(FontWeight.Bold)
      Text(this.status)
        .fontSize(14)
        .fontColor('#666666')
      TextInput({ placeholder: 'https://…/?token=…#dsh-harmony-v3=…', text: this.link })
        .onChange((value: string) => {
          this.link = value
        })
        .width('100%')
      Button(this.busy ? '绑定中…' : '绑定')
        .enabled(!this.busy)
        .width('100%')
        .onClick(() => {
          this.bind()
        })
      Text('配对一直有效，直到下一次扫码覆盖；本项目不提供过期、刷新或撤销。')
        .fontSize(12)
        .fontColor('#999999')
    }
    .width('100%')
    .height('100%')
    .padding(20)
    .justifyContent(FlexAlign.Center)
  }
}
