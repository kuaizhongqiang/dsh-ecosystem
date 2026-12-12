/**
 * WebSocket mux client for `wss://{authority}/api/remote.mux` (design §5.2).
 *
 * The socket carries text JSON frames only (a binary frame is closed with
 * 1003). Streams are opened by id; the host answers `item` / `error` / `end`.
 * The cookie is passed as a handshake header — the mux upgrade does not accept
 * a query token (design §3.4.3).
 */

import webSocket from '@ohos.net.webSocket'

import { ArgsEnvelope, MuxOpenFrame, MuxSimpleFrame } from './contracts'
import { authorityOf, muxUrl } from './urls'
import { Logger, redact } from '../util/redact'

/** Callbacks the pages provide. */
export interface MuxHandlers {
  onItem: (streamId: string, valueJson: string) => void
  onEnd: (streamId: string) => void
  onError: (streamId: string, message: string) => void
  onClosed: (code: number, reason: string) => void
}

interface ServerFrame {
  type: string
  streamId: string
  value?: Object
  error?: ServerFrameError
}

interface ServerFrameError {
  code: string
  message: string
}

interface HandshakeHeaders {
  Cookie: string
  Origin: string
}

interface ConnectOptions {
  header: Object
}

/** One live mux socket. Not concurrency-safe; the page owns one instance. */
export class MuxConnection {
  private socket: webSocket.WebSocket | null = null
  private handlers: MuxHandlers | null = null
  private opened: boolean = false
  private baseUrl: string = ''

  /**
   * Open the socket and install handlers.
   * @param baseUrl - advertised base URL.
   * @param cookie - dsh session cookie pair.
   * @param handlers - frame callbacks.
   * @returns true when the upgrade succeeded.
   */
  async connect(baseUrl: string, cookie: string, handlers: MuxHandlers): Promise<boolean> {
    this.baseUrl = baseUrl
    this.handlers = handlers
    const socket: webSocket.WebSocket = webSocket.createWebSocket()
    this.socket = socket
    socket.on('open', () => {
      this.opened = true
      Logger.info('mux opened')
    })
    socket.on('message', (error, data) => {
      if (error) {
        Logger.warn('mux message error: ' + redact(String(error)))
        return
      }
      if (typeof data === 'string') {
        this.handleText(data as string)
      } else {
        Logger.warn('mux received a binary frame; the host closes with 1003')
      }
    })
    socket.on('close', (error, result) => {
      this.opened = false
      const code: number = result === undefined ? 0 : (result.code as number)
      const reason: string = result === undefined ? '' : String(result.reason)
      Logger.info('mux closed: ' + code.toString() + ' ' + redact(reason))
      this.handlers?.onClosed(code, reason)
    })
    socket.on('error', (error) => {
      Logger.warn('mux socket error: ' + redact(String(error)))
    })
    const headers: HandshakeHeaders = {
      Cookie: cookie,
      Origin: 'https://' + authorityOf(baseUrl),
    }
    const options: ConnectOptions = { header: headers }
    try {
      return await socket.connect(muxUrl(baseUrl), options)
    } catch (error) {
      Logger.warn('mux connect failed: ' + redact(String(error)))
      return false
    }
  }

  /**
   * Open one logical stream.
   * @param streamId - caller-minted id.
   * @param endpoint - Remote endpoint (`session/follow`, `$events`, …).
   * @param args - positional arguments.
   */
  open(streamId: string, endpoint: string, args: Object[]): void {
    const payload: ArgsEnvelope = { args: args }
    const frame: MuxOpenFrame = {
      type: 'open',
      streamId: streamId,
      endpoint: endpoint,
      payload: payload,
    }
    this.sendText(JSON.stringify(frame))
  }

  /**
   * Cancel one stream.
   * @param streamId - the stream to cancel.
   */
  cancel(streamId: string): void {
    const frame: MuxSimpleFrame = { type: 'cancel', streamId: streamId }
    this.sendText(JSON.stringify(frame))
  }

  /** Close the socket (reconnect logic lives in the page). */
  close(): void {
    const socket: webSocket.WebSocket | null = this.socket
    this.socket = null
    this.opened = false
    if (socket !== null) {
      socket.close().catch((error: Object) => {
        Logger.warn('mux close failed: ' + redact(String(error)))
      })
    }
  }

  /** @returns whether the socket is currently open. */
  isOpen(): boolean {
    return this.opened
  }

  private sendText(text: string): void {
    const socket: webSocket.WebSocket | null = this.socket
    if (socket === null || !this.opened) {
      Logger.warn('mux send skipped: socket is not open')
      return
    }
    socket.send(text).catch((error: Object) => {
      Logger.warn('mux send failed: ' + redact(String(error)))
    })
  }

  private handleText(text: string): void {
    const handlers: MuxHandlers | null = this.handlers
    if (handlers === null) {
      return
    }
    let frame: ServerFrame
    try {
      frame = JSON.parse(text) as ServerFrame
    } catch (error) {
      Logger.warn('mux frame is not JSON')
      return
    }
    const streamId: string = frame.streamId === undefined ? '' : frame.streamId
    if (frame.type === 'item') {
      const valueJson: string = frame.value === undefined ? 'null' : JSON.stringify(frame.value)
      handlers.onItem(streamId, valueJson)
      return
    }
    if (frame.type === 'end') {
      handlers.onEnd(streamId)
      return
    }
    if (frame.type === 'error') {
      const message: string =
        frame.error === undefined ? 'stream error' : frame.error.code + ': ' + frame.error.message
      handlers.onError(streamId, message)
      return
    }
  }
}
