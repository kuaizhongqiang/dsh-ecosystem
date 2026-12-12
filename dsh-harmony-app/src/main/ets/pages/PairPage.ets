/**
 * Pairing page (design §4.2.1, §4.3.1; App contract HARMONY-APP-PAIRING-CONTRACT 2026-12-12).
 *
 * Two required inputs, each answering a different question:
 *   - the full pairing link carries `?token=` (cookie exchange) and the ticket
 *     fragment (`slotId`);
 *   - the readable pairing code `XXXX-XXXX` only answers "which slot", so a
 *     code-only bind additionally needs the deployment address and the launch
 *     token that the card displays next to the code.
 *
 * The system Scan Kit camera UI stays available for a QR-rendered link. The
 * binding control message is intercepted by the plugin on `agent/pre-step`, so
 * it never appears in the chat transcript and never gets an assistant reply.
 */

import router from '@ohos.router'
import common from '@ohos.app.ability.common'
import { BusinessError } from '@kit.BasicServicesKit'
import { scanBarcode, scanCore } from '@kit.ScanKit'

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

const SCAN_CANCEL_CODE: number = 1000500002
const PAIR_CODE_RE: RegExp = new RegExp('^[A-Za-z2-9]{4}-[A-Za-z2-9]{4}$')

function isPairCode(text: string): boolean {
  return PAIR_CODE_RE.test(text)
}

@Entry
@Component
struct PairPage {
  @State private pairingInput: string = ''
  @State private serverUrl: string = ''
  @State private launchToken: string = ''
  @State private codeMode: boolean = false
  @State private status: string = '输入插件页「鸿蒙」卡片上的配对码，或整条配对链接。'
  @State private busy: boolean = false

  private async scan(): Promise<void> {
    if (this.busy) {
      return
    }
    this.busy = true
    this.status = '正在打开扫码界面…'
    try {
      if (!canIUse('SystemCapability.Multimedia.Scan.ScanBarcode')) {
        this.busy = false
        this.status = '本机不支持系统扫码能力，请手动输入配对码或链接。'
        return
      }
      const context = getContext(this) as common.UIAbilityContext
      const options: scanBarcode.ScanOptions = {
        scanTypes: [scanCore.ScanType.QR_CODE],
        enableMultiMode: false,
        enableAlbum: true,
      }
      const result: scanBarcode.ScanResult = await scanBarcode.startScanForResult(context, options)
      this.busy = false
      this.pairingInput = result.originalValue
      this.codeMode = isPairCode(result.originalValue.trim())
      await this.bind()
    } catch (error) {
      const err: BusinessError = error as BusinessError
      this.busy = false
      if (err.code === SCAN_CANCEL_CODE) {
        this.status = '已取消扫码。'
        return
      }
      Logger.error('scan failed: ' + String(err.code))
      this.status = '扫码不可用（' + String(err.code) + '），请手动输入。'
    }
  }

  private async bind(): Promise<void> {
    if (this.busy) {
      return
    }
    const text: string = this.pairingInput.trim()
    if (text.length === 0) {
      this.status = '请输入配对码或配对链接。'
      return
    }
    const parsed: PairLink = parsePairLink(text)
    if (parsed.ok) {
      this.busy = true
      await this.runBind(parsed.baseUrl, parsed.token, parsed.ticket.slotId, '', parsed.ticket.pluginPubKey)
      return
    }
    if (isPairCode(text)) {
      const base: string = this.normaliseServerUrl(this.serverUrl)
      if (base.length === 0) {
        this.status = '配对码不含凭据：请补填部署地址（https://…）。'
        return
      }
      if (this.launchToken.trim().length === 0) {
        this.status = '配对码不含凭据：请补填卡片上链接里的 token。'
        return
      }
      this.busy = true
      await this.runBind(base, this.launchToken.trim(), '', text.toUpperCase(), '')
      return
    }
    this.status = '配对链接无效：' + parsed.error
  }

  private normaliseServerUrl(value: string): string {
    let base: string = value.trim()
    if (base.length === 0) {
      return ''
    }
    if (!base.startsWith('https://') && !base.startsWith('http://')) {
      base = 'https://' + base
    }
    while (base.endsWith('/')) {
      base = base.substring(0, base.length - 1)
    }
    return base
  }

  private async runBind(
    baseUrl: string,
    token: string,
    slotId: string,
    code: string,
    pluginPubKey: string,
  ): Promise<void> {
    this.status = '正在换取 dsh 会话凭据…'
    const exchanged = await exchangeToken(baseUrl, token)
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
    const rpc: RpcClient = new RpcClient(baseUrl, exchanged.cookie)
    const created = await rpc.call('session', 'create', new CreateRequest())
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
    const slotField: string = code.length > 0
      ? '"code":"' + code + '"'
      : '"slotId":"' + slotId + '"'
    const payloadText: string = '{' + slotField +
      ',"devicePubKey":"' + identity.devicePubKey +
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
    const prompted = await rpc.call('session', 'prompt', prompt)
    if (!prompted.ok) {
      this.status = this.explainRpc(prompted.error.code, prompted.error.message)
      this.busy = false
      return
    }

    const record: BindingRecord = {
      baseUrl: baseUrl,
      slotId: slotId,
      slotIdPrefix: slotId.length > 0 ? slotId.substring(0, 8) : 'code:' + code,
      sessionId: createValue.sessionId,
      deviceId: identity.deviceId,
      deviceName: this.deviceName(),
      pluginPubKeyPrefix: pluginPubKey.length > 0 ? pluginPubKey.substring(0, 12) : '',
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
      return 'dsh 启动凭据已失效（HTTP 401）：请在插件页重新出码后再试。'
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
      return '会话凭据被拒绝，请重新配对。'
    }
    if (code === 'CODE_MISMATCH') {
      return '配对码不匹配（可能已换码或已绑定）：请让插件页重新出码。'
    }
    if (code === 'SLOT_MISMATCH') {
      return '槽位不匹配：请重新获取配对链接或配对码。'
    }
    if (code === 'NONCE_REPLAYED') {
      return '本次绑定请求重复提交，请重试一次。'
    }
    if (code === 'NO_ACTIVE_SLOT') {
      return '服务端没有活跃配对槽位：请在插件页点「扫码绑定」重新出码。'
    }
    if (code === 'TRUST_FENCE') {
      return '部署侧未放行 Origin/Host。'
    }
    return 'RPC 失败：' + redact(code + ' ' + message)
  }

  build() {
    Column({ space: 12 }) {
      Text('配对鸿蒙设备')
        .fontSize(22)
        .fontWeight(FontWeight.Bold)
      Text(this.status)
        .fontSize(14)
        .fontColor('#666666')
        .textAlign(TextAlign.Center)
        .width('100%')
      TextInput({ placeholder: '配对码 XXXX-XXXX 或整条配对链接', text: this.pairingInput })
        .onChange((value: string) => {
          this.pairingInput = value
          this.codeMode = isPairCode(value.trim())
        })
        .width('100%')
      if (this.codeMode) {
        Text('配对码不含凭据，还需要卡片上链接里的部署地址与 token：')
          .fontSize(12)
          .fontColor('#999999')
          .width('100%')
        TextInput({ placeholder: '部署地址 https://…', text: this.serverUrl })
          .onChange((value: string) => {
            this.serverUrl = value
          })
          .width('100%')
        TextInput({ placeholder: 'launch token（?token= 后面的值）', text: this.launchToken })
          .onChange((value: string) => {
            this.launchToken = value
          })
          .width('100%')
      }
      Button(this.busy ? '正在绑定…' : '绑定')
        .width('100%')
        .height(48)
        .fontSize(18)
        .enabled(!this.busy)
        .onClick(() => {
          this.bind()
        })
      Button('扫码识别配对链接')
        .fontSize(13)
        .fontColor('#0A59F7')
        .backgroundColor(Color.Transparent)
        .width('100%')
        .enabled(!this.busy)
        .onClick(() => {
          this.scan()
        })
      Text('配对一直有效，直到下一次配对覆盖；本项目不提供过期、刷新或撤销。')
        .fontSize(12)
        .fontColor('#999999')
        .textAlign(TextAlign.Center)
        .width('100%')
    }
    .width('100%')
    .height('100%')
    .padding(20)
    .justifyContent(FlexAlign.Center)
  }
}
