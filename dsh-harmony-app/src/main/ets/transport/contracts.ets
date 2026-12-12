/**
 * Wire contracts shared by the HarmonyOS shell.
 *
 * These mirror `deepseek-harness` facts verified against the submodule
 * (2026-12-12):
 *   - unary RPC: `POST /api/{namespace}/{method}`, JSON envelope
 *     `{ type:'client-request', rpcId, method, payload:{args:[…]} }` and
 *     `{ type:'server-response', rpcId, result:{ok,value}|{ok:false,error} }`
 *     (`packages/client/connection/src/rpc.ts`).
 *   - stream mux: `wss://{authority}/api/remote.mux`; client frames
 *     `{type:'open',streamId,endpoint,payload}` / `{type:'item'}` /
 *     `{type:'end'}` / `{type:'cancel'}`; server frames `item|error|end`
 *     (`packages/api/gateway/src/stream-protocol.ts`).
 *   - pairing ticket: `#dsh-harmony-v3=<base64url(JSON)>` (design §4.2).
 */

/** Visible marker for the binding control message (design §4.3.1). */
export const BIND_MARKER: string = 'DSH_HARMONY_BIND_V1'

/** QR fragment key carrying the pairing ticket. */
export const QR_FRAGMENT_KEY: string = 'dsh-harmony-v3'

/** Ticket carried in the pairing QR fragment. */
export interface PairTicket {
  v: number
  slotId: string
  pluginPubKey: string
  name?: string
}

/** One parsed pairing link (public URL + dsh launch token + ticket). */
export interface PairLink {
  ok: boolean
  baseUrl: string
  token: string
  ticket: PairTicket
  error: string
}

/** Control message payload (`DSH_HARMONY_BIND_V1`). */
export interface BindPayload {
  slotId: string
  devicePubKey: string
  nonce: string
  name: string
  deviceId: string
}

/** Carrier-neutral RPC failure. */
export interface RpcErrorInfo {
  code: string
  message: string
}

/** Result of one unary RPC call; `valueJson` is the raw success value. */
export interface RpcCallResult {
  ok: boolean
  valueJson: string
  error: RpcErrorInfo
  httpStatus: number
}

/** Result of the dsh launch-token → session-cookie exchange. */
export interface ExchangeResult {
  ok: boolean
  cookie: string
  httpStatus: number
  error: string
}

/** One session row from `session/list`. */
export interface SessionSummary {
  sessionId: string
  updatedAt: number
  running: boolean
  blank: boolean
  agentAvailable: boolean
}

/** `session/list` value. */
export interface SessionListValue {
  items: SessionSummary[]
}

/** `session/create` value. */
export interface SessionCreateValue {
  sessionId: string
  agentPreset?: string
}

/** One text part of a prompt. */
export interface PromptContentPart {
  type: string
  text: string
}

/** `session/prompt` request. */
export interface SessionPromptRequest {
  requestId: string
  sessionId: string
  mode: string
  content: PromptContentPart[]
  clientTimeZone?: string
}

/** Session address used by `session/follow`. */
export interface SessionAddress {
  sessionId: string
}

/** `session/follow` request. */
export interface SessionFollowRequest {
  address: SessionAddress
  maxMessages?: number
  assistantStream?: boolean
}

/** Standard Remote payload: positional args. */
export interface ArgsEnvelope {
  args: Object[]
}

/** Client mux frame (text JSON). */
export interface MuxOpenFrame {
  type: string
  streamId: string
  endpoint: string
  payload: ArgsEnvelope
}

/** Client mux close/cancel frame. */
export interface MuxSimpleFrame {
  type: string
  streamId: string
}
