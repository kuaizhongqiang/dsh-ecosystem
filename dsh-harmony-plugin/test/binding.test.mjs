import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createBindingListener,
  extractMessageText,
  findBindMessage,
  parseBindPayloadText,
  parseBindText,
} from '../src/binding.mjs'
import { BIND_MARKER } from '../src/pairing.mjs'

test('extractMessageText reads text parts, plain text and strings', () => {
  assert.equal(extractMessageText('hello'), 'hello')
  assert.equal(
    extractMessageText({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }),
    'a\nb',
  )
  assert.equal(extractMessageText({ text: 'plain' }), 'plain')
  assert.equal(extractMessageText(null), '')
})

test('parseBindText only recognizes the marker as the first line', () => {
  const hit = parseBindText(`${BIND_MARKER}\n{"slotId":"s","nonce":"n","devicePubKey":"k"}`)
  assert.deepEqual(hit, {
    marker: BIND_MARKER,
    payload: { slotId: 's', nonce: 'n', devicePubKey: 'k' },
  })
  assert.equal(parseBindText('hello there'), null)
  assert.equal(parseBindText(`hello\n${BIND_MARKER}\n{}`), null)
  assert.deepEqual(parseBindText(BIND_MARKER), null)
  assert.deepEqual(parseBindText(`${BIND_MARKER}\nnot json`), { marker: BIND_MARKER, payload: {} })
})

test('parseBindPayloadText accepts JSON and base64url JSON', () => {
  const payload = { slotId: 's', devicePubKey: 'k', nonce: 'n' }
  assert.deepEqual(parseBindPayloadText(JSON.stringify(payload)), payload)
  assert.deepEqual(parseBindPayloadText(Buffer.from(JSON.stringify(payload)).toString('base64url')), payload)
  assert.equal(parseBindPayloadText('not-json'), null)
})

test('findBindMessage finds the control message among chat messages', () => {
  const found = findBindMessage([
    { content: [{ type: 'text', text: 'normal chat' }] },
    { content: [{ type: 'text', text: `${BIND_MARKER}\n{"slotId":"s"}` }] },
  ])
  assert.equal(found.index, 1)
  assert.deepEqual(found.payload, { slotId: 's' })
  assert.equal(findBindMessage([{ content: [{ type: 'text', text: 'hi' }] }]), null)
  assert.equal(findBindMessage(undefined), null)
})

test('listener delegates ordinary chat to next()', async () => {
  let called = false
  const listener = createBindingListener({
    pairing: { confirm: async () => ({ ok: true }) },
  })
  const decision = await listener(
    { messages: [{ content: [{ type: 'text', text: 'hello' }] }] },
    async () => {
      called = true
      return { kind: 'enter', messages: [] }
    },
  )
  assert.equal(called, true)
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
})

test('listener consumes the control message and never answers it', async () => {
  const seen = []
  const listener = createBindingListener({
    pairing: {
      confirm: async (payload, context) => {
        seen.push({ payload, context })
        return { ok: true, status: 'bound', slotIdPrefix: 'abc', deviceKeyPrefix: 'def' }
      },
    },
    sessionIdOf: () => 'session-9',
  })
  const decision = await listener(
    {
      agent: { session: { id: 'session-9' } },
      messages: [
        {
          content: [
            { type: 'text', text: `${BIND_MARKER}\n{"slotId":"slot-id","nonce":"nonce-value-123456","devicePubKey":"key"}` },
          ],
        },
      ],
    },
    async () => {
      throw new Error('a control message must not reach next()')
    },
  )
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].context.sessionId, 'session-9')
  assert.equal(seen[0].payload.slotId, 'slot-id')
})

test('listener survives a confirmation error and still drops the message', async () => {
  const listener = createBindingListener({
    pairing: {
      confirm: async () => {
        throw Object.assign(new Error('boom'), { code: 'X' })
      },
    },
  })
  const decision = await listener(
    { messages: [{ content: [{ type: 'text', text: `${BIND_MARKER}\n{}` }] }] },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(decision, { kind: 'reject' })
})
