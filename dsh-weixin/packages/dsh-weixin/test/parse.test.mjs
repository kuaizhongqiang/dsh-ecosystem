import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ITEM_LABELS,
  isUserMessage,
  messageKey,
  normalizeMessage,
  parseItem,
  readCdnMedia,
} from '../src/inbound/parse.mjs'
import {
  FIXTURE_KEY_HEX,
  FIXTURE_TIMESTAMP,
  readFixtureJson,
} from './helpers.mjs'

const ACCOUNT = 'acct-1'

async function fixtureMessage(index) {
  const fixture = await readFixtureJson('fixture-updates.json')
  return fixture.msgs[index]
}

test('normalizeMessage parses all five item types from the fixture', async () => {
  const raw = await fixtureMessage(0)
  const message = normalizeMessage(raw, { accountId: ACCOUNT })

  assert.equal(message.id, 'fixture-msg-0001')
  assert.equal(message.accountId, ACCOUNT)
  assert.equal(message.messageType, 1)
  assert.equal(message.fromUserId, 'fixture-user@im.wechat')
  assert.equal(message.toUserId, 'fixture-bot@im.bot')
  assert.equal(message.timestamp, FIXTURE_TIMESTAMP)
  assert.equal(message.contextToken, 'fixture-context-token')
  assert.equal(message.hasMedia, true)
  assert.deepEqual(
    message.items.map((item) => item.kind),
    ['text', 'image', 'voice', 'file', 'video'],
  )

  const [text, image, voice, file, video] = message.items
  assert.equal(text.text, '五个 item 的夹具消息')
  assert.equal(image.aesKey, FIXTURE_KEY_HEX)
  assert.equal(image.media.encryptQueryParam, 'fixture-image')
  assert.equal(image.media.fullUrl.includes('fixture-image'), true)

  assert.equal(voice.text, '语音转写：你好')
  assert.equal(voice.encodeType, 6)
  assert.equal(voice.sampleRate, 24000)

  assert.equal(file.name, '../../文档.pdf')
  assert.equal(file.media.aesKey, 'MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=')

  assert.equal(video.media.encryptQueryParam, 'fixture-video')

  assert.equal(
    message.body,
    ['五个 item 的夹具消息', '[图片]', '语音转写：你好', '[文件]', '[视频]'].join('\n'),
  )
  assert.equal(message.text, ['五个 item 的夹具消息', '语音转写：你好'].join('\n'))
})

test('voice without server transcript keeps a media reference and a placeholder', async () => {
  const raw = await fixtureMessage(1)
  const message = normalizeMessage(raw, { accountId: ACCOUNT })

  assert.deepEqual(
    message.items.map((item) => item.kind),
    ['voice'],
  )
  assert.equal(message.items[0].text, '')
  assert.equal(message.items[0].media.encryptQueryParam, 'fixture-voice-2')
  assert.equal(message.body, ITEM_LABELS[3])
})

test('unknown item types are preserved as unsupported placeholders', () => {
  const message = normalizeMessage(
    {
      message_id: 'msg-unknown',
      message_type: 1,
      item_list: [{ type: 99 }, null, { type: 1, text_item: { text: 'after' } }],
    },
    { accountId: ACCOUNT },
  )

  assert.deepEqual(
    message.items.map((item) => item.kind),
    ['unsupported', 'text'],
  )
  assert.equal(message.items[0].itemType, 99)
  assert.equal(message.body, ['[不支持的消息]', 'after'].join('\n'))
})

test('camelCase aliases from the design doc are accepted', () => {
  const item = parseItem({
    type: 2,
    imageItem: {
      aesKey: FIXTURE_KEY_HEX,
      media: {
        encryptQueryParam: 'camel-image',
        aesKey: 'ABEiM0RVZneImaq7zN3u/w==',
        encryptType: 1,
        fullUrl: 'https://example.test/camel',
      },
    },
  })
  assert.equal(item.kind, 'image')
  assert.equal(item.aesKey, FIXTURE_KEY_HEX)
  assert.equal(item.media.encryptQueryParam, 'camel-image')
  assert.equal(item.media.encryptType, 1)
  assert.equal(item.media.fullUrl, 'https://example.test/camel')

  const voice = parseItem({ type: 3, voiceItem: { text: '转写', sampleRate: 16000 } })
  assert.equal(voice.text, '转写')
  assert.equal(voice.sampleRate, 16000)
})

test('readCdnMedia requires a resolvable reference', () => {
  assert.equal(readCdnMedia({}), null)
  assert.equal(readCdnMedia({ aes_key: 'only-key' }), null)
  assert.deepEqual(readCdnMedia({ encrypt_query_param: 'p' }), {
    encryptQueryParam: 'p',
    aesKey: '',
    fullUrl: '',
    encryptType: 0,
  })
})

test('parseItem returns null for non-object items', () => {
  assert.equal(parseItem(null), null)
  assert.equal(parseItem('text'), null)
  assert.equal(parseItem(42), null)
})

test('isUserMessage accepts type 1 / missing and rejects bot messages', () => {
  assert.equal(isUserMessage({ message_type: 1 }), true)
  assert.equal(isUserMessage({}), true)
  assert.equal(isUserMessage({ message_type: 2 }), false)
  assert.equal(isUserMessage({ message_type: 0 }), false)
  assert.equal(isUserMessage({ messageType: 1 }), true)
})

test('messageKey falls back to item.msg_id and tolerates numeric ids', () => {
  assert.equal(messageKey({ message_id: 'top' }), 'top')
  assert.equal(messageKey({ message_id: 123 }), '123')
  assert.equal(messageKey({ item_list: [{ msg_id: 'item-id' }] }), 'item-id')
  assert.equal(messageKey({ item_list: [{ msg_id: 456 }] }), '456')
  assert.equal(messageKey({ item_list: [{ type: 1 }] }), null)
  assert.equal(messageKey(null), null)
})
