/**
 * Pairing-link parsing (design §4.2).
 *
 * The QR payload is a dsh launch URL plus a fragment:
 *
 *   https://<public-host>/?token=<launch-token>#dsh-harmony-v3=<base64url>
 *
 * The platform Scan Kit is not part of the OpenHarmony SDK this project
 * builds against, so the shell accepts the complete link (paste / share) and
 * parses it here. A future scan source only has to hand this function the
 * decoded text.
 */

import util from '@ohos.util'

import { PairLink, PairTicket } from './contracts'

const FRAGMENT_KEY: string = 'dsh-harmony-v3'

function emptyTicket(): PairTicket {
  const ticket: PairTicket = { v: 0, slotId: '', pluginPubKey: '' }
  return ticket
}

function failed(error: string): PairLink {
  const link: PairLink = {
    ok: false,
    baseUrl: '',
    token: '',
    ticket: emptyTicket(),
    error: error,
  }
  return link
}

function padBase64(text: string): string {
  let out: string = text.replace(/-/g, '+').replace(/_/g, '/')
  while (out.length % 4 !== 0) {
    out = out + '='
  }
  return out
}

/**
 * Decode a base64url UTF-8 string (ticket fragments and QR payloads).
 * @param text - base64url text.
 * @returns decoded text, or an empty string when decoding fails.
 */
export function decodeBase64Url(text: string): string {
  try {
    const helper: util.Base64Helper = new util.Base64Helper()
    const bytes: Uint8Array = helper.decodeSync(padBase64(text))
    return util.TextDecoder.create('utf-8').decodeToString(bytes)
  } catch (error) {
    return ''
  }
}

function decodePercent(text: string): string {
  let out: string = text
  try {
    out = out.replace(/%([0-9A-Fa-f]{2})/g, (match: string, hex: string) => {
      const code: number = parseInt(hex, 16)
      return String.fromCharCode(code)
    })
  } catch (error) {
    return text
  }
  return out
}

/**
 * Parse one pairing link.
 * @param input - the complete link the user pasted or scanned.
 * @returns the parsed link; `ok` is false with a stable `error` code otherwise.
 */
export function parsePairLink(input: string): PairLink {
  const text: string = input.trim()
  if (text.length === 0) {
    return failed('PAIR_LINK_EMPTY')
  }
  if (!text.startsWith('https://') && !text.startsWith('http://')) {
    return failed('PAIR_LINK_NOT_HTTP')
  }
  const hashAt: number = text.indexOf('#')
  const head: string = hashAt >= 0 ? text.substring(0, hashAt) : text
  const fragment: string = hashAt >= 0 ? text.substring(hashAt + 1) : ''
  const markerAt: number = fragment.indexOf(FRAGMENT_KEY + '=')
  if (markerAt < 0) {
    return failed('PAIR_LINK_NO_FRAGMENT')
  }
  const ticketText: string = fragment.substring(markerAt + FRAGMENT_KEY.length + 1)
  const decoded: string = decodeBase64Url(ticketText)
  if (decoded.length === 0) {
    return failed('PAIR_LINK_BAD_TICKET')
  }
  let ticket: PairTicket
  try {
    ticket = JSON.parse(decoded) as PairTicket
  } catch (error) {
    return failed('PAIR_LINK_BAD_TICKET')
  }
  if (ticket.v !== 3 || ticket.slotId.length === 0 || ticket.pluginPubKey.length === 0) {
    return failed('PAIR_LINK_BAD_TICKET')
  }

  const queryAt: number = head.indexOf('?')
  const baseUrl: string = queryAt >= 0 ? head.substring(0, queryAt) : head
  let token: string = ''
  if (queryAt >= 0) {
    const query: string = head.substring(queryAt + 1)
    const parts: string[] = query.split('&')
    for (let index = 0; index < parts.length; index++) {
      const part: string = parts[index]
      if (part.startsWith('token=')) {
        token = decodePercent(part.substring('token='.length))
      }
    }
  }
  if (token.length === 0) {
    return failed('PAIR_LINK_NO_TOKEN')
  }
  const link: PairLink = {
    ok: true,
    baseUrl: baseUrl,
    token: token,
    ticket: ticket,
    error: '',
  }
  return link
}
