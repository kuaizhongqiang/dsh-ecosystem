/**
 * Unary RPC over the dsh HTTP carrier (design §5.2, §5.3).
 *
 * `POST /api/{namespace}/{method}` with the Connection envelope; the response
 * echoes the same `rpcId`. HTTP 401/403/409 are transport-level outcomes and
 * are surfaced with stable codes so the UI can route them (re-pair, deployment
 * trust, duplicate socket).
 */

import http from '@ohos.net.http'

import { RpcCallResult, RpcErrorInfo } from './contracts'
import { apiUrl, authorityOf } from './urls'
import { Logger, redact } from '../util/redact'

interface RpcHeaders {
  Accept: string
  Origin: string
  Cookie: string
  'Content-Type': string
}

interface ClientRequestEnvelope {
  type: string
  rpcId: string
  method: string
  payload: Object
}

interface ArgsPayload {
  args: Record<string, Object>
}

interface ServerErrorBody {
  code: string
  message: string
}

interface ServerResultBody {
  ok: boolean
  value?: Object
  error?: ServerErrorBody
}

interface ServerResponseEnvelope {
  type: string
  rpcId: string
  result: ServerResultBody
}

function failure(httpStatus: number, code: string, message: string): RpcCallResult {
  const error: RpcErrorInfo = { code: code, message: message }
  const result: RpcCallResult = {
    ok: false,
    valueJson: '',
    error: error,
    httpStatus: httpStatus,
  }
  return result
}

/** Monotone correlation id per client instance. */
let rpcSequence: number = 0

function nextRpcId(): string {
  rpcSequence = rpcSequence + 1
  return 'harmony-' + Date.now().toString() + '-' + rpcSequence.toString()
}

/** One authenticated dsh API client bound to a (baseUrl, cookie) pair. */
export class RpcClient {
  private baseUrl: string
  private cookie: string

  constructor(baseUrl: string, cookie: string) {
    this.baseUrl = baseUrl
    this.cookie = cookie
  }

  /**
   * Call one Remote method.
   * @param namespace - Remote namespace (`session`, `$events`, …).
   * @param method - method name.
   * @param requestBody - the single named argument object of the Remote method.
   * @param argName - descriptor argument name: "request" for session create/prompt, "_request" for list.
   * @returns the decoded result.
   */
  async call(
    namespace: string,
    method: string,
    requestBody: Object,
    argName: string = 'request',
  ): Promise<RpcCallResult> {
    const endpoint: string = namespace + '/' + method
    const args: Record<string, Object> = {}
    args[argName] = requestBody
    const payload: ArgsPayload = { args: args }
    const envelope: ClientRequestEnvelope = {
      type: 'client-request',
      rpcId: nextRpcId(),
      method: endpoint,
      payload: payload,
    }
    const header: RpcHeaders = {
      Accept: 'application/json',
      Origin: 'https://' + authorityOf(this.baseUrl),
      Cookie: this.cookie,
      'Content-Type': 'application/json',
    }
    const request: http.HttpRequest = http.createHttp()
    try {
      const response: http.HttpResponse = await request.request(
        apiUrl(this.baseUrl, namespace, method),
        {
          method: http.RequestMethod.POST,
          header: header,
          extraData: JSON.stringify(envelope),
          connectTimeout: 15000,
          readTimeout: 30000,
          expectDataType: http.HttpDataType.STRING,
        },
      )
      const status: number = response.responseCode as number
      if (status === 401) {
        return failure(status, 'UNAUTHORIZED', '会话 cookie 无效或已过期，请重新扫码')
      }
      if (status === 403) {
        return failure(status, 'TRUST_FENCE', 'Host/Origin 未被 trusted-host 放行（部署侧检查）')
      }
      if (status === 409) {
        return failure(status, 'DUPLICATE_SOCKET', '同一 cookie 已占用 WSS 连接，关闭旧连接后重试')
      }
      if (status !== 200) {
        return failure(status, 'HTTP_' + status.toString(), 'RPC 返回非 200')
      }
      const body: string = typeof response.result === 'string' ? response.result as string : ''
      if (body.length === 0) {
        return failure(status, 'EMPTY_BODY', 'RPC 响应为空')
      }
      let decoded: ServerResponseEnvelope
      try {
        decoded = JSON.parse(body) as ServerResponseEnvelope
      } catch (error) {
        return failure(status, 'BAD_ENVELOPE', 'RPC 响应不是 JSON')
      }
      if (decoded.type !== 'server-response') {
        return failure(status, 'BAD_ENVELOPE', 'RPC 响应缺少 server-response 信封')
      }
      if (decoded.result.ok === true) {
        const valueJson: string =
          decoded.result.value === undefined ? 'null' : JSON.stringify(decoded.result.value)
        const ok: RpcCallResult = { ok: true, valueJson: valueJson, error: { code: '', message: '' }, httpStatus: status }
        return ok
      }
      const errorBody: ServerErrorBody =
        decoded.result.error === undefined ? { code: 'REMOTE', message: '远端返回失败' } : decoded.result.error
      return failure(status, errorBody.code, errorBody.message)
    } catch (error) {
      Logger.warn('rpc ' + endpoint + ' failed: ' + redact(String(error)))
      return failure(0, 'NETWORK', '网络请求失败')
    } finally {
      request.destroy()
    }
  }
}
