import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'

import {
  MediaError,
  buildDownloadUrl,
  decryptAesEcb,
  detectImageExtension,
  downloadAndDecrypt,
  encryptAesEcb,
  fetchCapped,
  mediaDate,
  mediaDirFor,
  normalizeMessage,
  parseAesKey,
  resolveMediaItems,
  safeBasename,
  sanitizeSegment,
} from '../src/inbound/index.mjs'
import {
  FIXTURE_KEY_HEX,
  FIXTURE_TIMESTAMP,
  cdnMedia,
  fixtureFetch,
  makeMessage,
  makeTempHome,
  plainFetch,
  readFixture,
  readFixtureJson,
} from './helpers.mjs'

const ACCOUNT = 'acct-1'
const EXPECTED_DATE = '2026-11-30'

async function fixtureMessage(index) {
  const fixture = await readFixtureJson('fixture-updates.json')
  return fixture.msgs[index]
}

async function expectMediaError(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err instanceof MediaError, true)
    assert.equal(err.code, code)
    return true
  })
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

test('parseAesKey supports hex, base64(raw), and base64(hex)', () => {
  const expected = Buffer.from(FIXTURE_KEY_HEX, 'hex')
  const hex = FIXTURE_KEY_HEX
  const base64Raw = expected.toString('base64')
  const base64Hex = Buffer.from(FIXTURE_KEY_HEX, 'utf8').toString('base64')

  assert.deepEqual(parseAesKey(hex), expected)
  assert.deepEqual(parseAesKey(base64Raw), expected)
  assert.deepEqual(parseAesKey(base64Hex), expected)
})

test('parseAesKey rejects malformed keys', async () => {
  assert.throws(
    () => parseAesKey(''),
    (err) => err instanceof MediaError && err.code === 'MISSING_AES_KEY',
  )
  for (const value of ['not-a-key', Buffer.alloc(8, 1).toString('base64')]) {
    assert.throws(
      () => parseAesKey(value),
      (err) => err instanceof MediaError && err.code === 'INVALID_AES_KEY',
    )
  }
})

test('encrypted fixture decrypts to the committed plaintext', async () => {
  const [encrypted, plaintext] = await Promise.all([
    readFixture('encrypted-image.bin'),
    readFixture('plaintext-image.bin'),
  ])
  const decrypted = decryptAesEcb(encrypted, Buffer.from(FIXTURE_KEY_HEX, 'hex'))
  assert.deepEqual(decrypted, plaintext)
  assert.equal(detectImageExtension(decrypted), '.png')

  const roundTrip = encryptAesEcb(plaintext, Buffer.from(FIXTURE_KEY_HEX, 'hex'))
  assert.deepEqual(roundTrip, encrypted)
})

test('decryptAesEcb rejects non-block-aligned ciphertext', async () => {
  await expectMediaError(
    Promise.resolve().then(() =>
      decryptAesEcb(Buffer.alloc(15), Buffer.from(FIXTURE_KEY_HEX, 'hex')),
    ),
    'DECRYPT_FAILED',
  )
})

test('safeBasename strips traversal and platform separators', () => {
  assert.equal(safeBasename('../../etc/passwd'), 'passwd')
  assert.equal(safeBasename('..\\..\\Windows\\evil.exe'), 'evil.exe')
  assert.equal(safeBasename('C:\\Temp\\文档.pdf'), '文档.pdf')
  assert.equal(safeBasename('...'), 'attachment')
  assert.equal(safeBasename(''), 'attachment')
  assert.equal(safeBasename('a\u0000b.txt'), 'ab.txt')
  assert.equal(safeBasename('a'.repeat(200) + '.txt').length <= 120, true)
  assert.equal(safeBasename('a'.repeat(200) + '.txt').endsWith('.txt'), true)
})

test('sanitizeSegment keeps ids to one safe path segment', () => {
  assert.equal(sanitizeSegment('../evil'), '_evil')
  assert.equal(sanitizeSegment(''), 'default')
  assert.equal(sanitizeSegment('acct-1@im.bot'), 'acct-1@im.bot')
  assert.equal(sanitizeSegment('x'.repeat(200)).length, 64)
})

test('mediaDate and mediaDirFor use the UTC date of the message', () => {
  assert.equal(mediaDate(FIXTURE_TIMESTAMP), EXPECTED_DATE)
  assert.equal(mediaDate(null, () => FIXTURE_TIMESTAMP), EXPECTED_DATE)
  assert.equal(
    mediaDirFor({
      dshHome: '/tmp/dsh-home',
      accountId: '../acct',
      timestamp: FIXTURE_TIMESTAMP,
    }),
    join('/tmp/dsh-home', 'weixin', 'media', '_acct', EXPECTED_DATE),
  )
})

test('buildDownloadUrl prefers full_url and falls back to encrypted_query_param', () => {
  const full = 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=abc'
  assert.equal(
    buildDownloadUrl({ fullUrl: full, encryptQueryParam: 'ignored' }),
    full,
  )
  assert.equal(
    buildDownloadUrl({ encryptQueryParam: 'a b', fullUrl: '' }, 'https://cdn.example/base/'),
    'https://cdn.example/base/download?encrypted_query_param=a%20b',
  )
  assert.throws(
    () => buildDownloadUrl({ fullUrl: 'ftp://cdn.example/x' }),
    (err) => err instanceof MediaError && err.code === 'MEDIA_DOWNLOAD_FAILED',
  )
  assert.throws(
    () => buildDownloadUrl({ fullUrl: 'https://user:pass@cdn.example/x' }),
    (err) => err instanceof MediaError && err.code === 'MEDIA_DOWNLOAD_FAILED',
  )
  assert.throws(
    () => buildDownloadUrl({}),
    (err) => err instanceof MediaError && err.code === 'MEDIA_MISSING',
  )
})

test('fetchCapped enforces Content-Length, streaming and HTTP failures', async () => {
  const small = Buffer.alloc(8, 1)
  const contentLengthResponse = new Response(small, {
    status: 200,
    headers: { 'content-length': '9999' },
  })
  await expectMediaError(
    fetchCapped(async () => contentLengthResponse, 'https://cdn.example/x', 32),
    'MEDIA_TOO_LARGE',
  )

  const streamedResponse = new Response(Buffer.alloc(64, 1), { status: 200 })
  await expectMediaError(
    fetchCapped(async () => streamedResponse, 'https://cdn.example/x', 32),
    'MEDIA_TOO_LARGE',
  )

  await expectMediaError(
    fetchCapped(async () => new Response('missing', { status: 404 }), 'https://cdn.example/x', 32),
    'MEDIA_DOWNLOAD_FAILED',
  )

  await expectMediaError(
    fetchCapped(async () => {
      throw new Error('network down')
    }, 'https://cdn.example/x', 32),
    'MEDIA_DOWNLOAD_FAILED',
  )
})

test('downloadAndDecrypt decrypts the CDN payload end-to-end', async () => {
  const { buffer, decrypted } = await downloadAndDecrypt({
    media: {
      encryptQueryParam: 'fixture-image',
      fullUrl: 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=fixture-image',
      aesKey: '',
    },
    aesKey: FIXTURE_KEY_HEX,
    fetch: fixtureFetch,
  })
  assert.equal(decrypted, true)
  assert.deepEqual(buffer, await readFixture('plaintext-image.bin'))
})

test('resolveMediaItems writes all media under the account/date directory', async (t) => {
  const dshHome = await makeTempHome(t)
  const raw = await fixtureMessage(0)
  const message = normalizeMessage(raw, { accountId: ACCOUNT })
  const resolved = await resolveMediaItems(message, {
    dshHome,
    accountId: ACCOUNT,
    fetch: fixtureFetch,
    transcodeVoice: async () => null,
    now: () => FIXTURE_TIMESTAMP,
  })

  assert.equal(resolved.mediaErrors.length, 0)
  assert.equal(resolved.attachments.length, 3)
  const expectedDir = join(dshHome, 'weixin', 'media', ACCOUNT, EXPECTED_DATE)
  for (const attachment of resolved.attachments) {
    assert.equal(dirname(attachment.path), expectedDir)
    assert.equal(await exists(attachment.path), true)
    assert.equal((await stat(attachment.path)).mode & 0o777, 0o600)
    assert.deepEqual(await readFile(attachment.path), await readFixture('plaintext-image.bin'))
  }

  const kinds = resolved.attachments.map((attachment) => attachment.kind)
  assert.deepEqual(kinds, ['image', 'file', 'video'])
  assert.equal(basename(resolved.attachments[0].path), 'fixture-msg-0001-2-image.png')
  assert.equal(basename(resolved.attachments[1].path), 'fixture-msg-0001-4-文档.pdf')
  assert.equal(basename(resolved.attachments[2].path), 'fixture-msg-0001-5-video.mp4')
  assert.equal(resolved.attachments[0].mediaType, 'image/png')
  assert.equal(resolved.attachments[1].mediaType, 'application/pdf')
  assert.equal(resolved.attachments[2].mediaType, 'video/mp4')

  const voice = resolved.items.find((item) => item.kind === 'voice')
  assert.equal(voice.text, '语音转写：你好')
  assert.equal(voice.transcribed, true)
  assert.equal(voice.path, undefined)
})

test('voice without transcript falls back to raw silk and can transcode', async (t) => {
  const raw = await fixtureMessage(1)
  const message = normalizeMessage(raw, { accountId: ACCOUNT })

  const dshHomeSilk = await makeTempHome(t)
  const silk = await resolveMediaItems(message, {
    dshHome: dshHomeSilk,
    accountId: ACCOUNT,
    fetch: fixtureFetch,
    transcodeVoice: async () => null,
    now: () => FIXTURE_TIMESTAMP,
  })
  assert.equal(silk.attachments.length, 1)
  assert.equal(silk.attachments[0].transcoded, false)
  assert.equal(silk.attachments[0].mediaType, 'audio/silk')
  assert.equal(basename(silk.attachments[0].path), 'fixture-msg-0002-1-voice.silk')

  const dshHomeWav = await makeTempHome(t)
  const wav = await resolveMediaItems(message, {
    dshHome: dshHomeWav,
    accountId: ACCOUNT,
    fetch: fixtureFetch,
    transcodeVoice: async () => Buffer.from('fake-wav'),
    now: () => FIXTURE_TIMESTAMP,
  })
  assert.equal(wav.attachments.length, 1)
  assert.equal(wav.attachments[0].transcoded, true)
  assert.equal(wav.attachments[0].mediaType, 'audio/wav')
  assert.deepEqual(await readFile(wav.attachments[0].path), Buffer.from('fake-wav'))
})

test('oversized media degrades to an error and writes nothing', async (t) => {
  const dshHome = await makeTempHome(t)
  const raw = await fixtureMessage(0)
  const message = normalizeMessage(raw, { accountId: ACCOUNT })
  const resolved = await resolveMediaItems(message, {
    dshHome,
    accountId: ACCOUNT,
    maxBytes: 32,
    fetch: fixtureFetch,
    now: () => FIXTURE_TIMESTAMP,
  })

  assert.equal(resolved.attachments.length, 0)
  assert.equal(
    resolved.mediaErrors.every((item) => item.error === 'MEDIA_TOO_LARGE'),
    true,
  )
  const mediaRoot = join(dshHome, 'weixin', 'media', ACCOUNT, EXPECTED_DATE)
  assert.equal(await exists(mediaRoot), false)
})

test('missing key and decrypt failures degrade per attachment', async (t) => {
  const dshHome = await makeTempHome(t)

  const fileWithoutKey = makeMessage({
    id: 'msg-no-key',
    itemList: [
      {
        type: 4,
        file_item: {
          file_name: 'no-key.txt',
          media: {
            encrypt_query_param: 'no-key',
            full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=no-key',
          },
        },
      },
    ],
  })
  const missingKey = await resolveMediaItems(normalizeMessage(fileWithoutKey, { accountId: ACCOUNT }), {
    dshHome,
    accountId: ACCOUNT,
    fetch: fixtureFetch,
    now: () => FIXTURE_TIMESTAMP,
  })
  assert.equal(missingKey.attachments.length, 0)
  assert.equal(missingKey.mediaErrors[0].error, 'MISSING_AES_KEY')

  const badCiphertext = makeMessage({
    id: 'msg-bad-cipher',
    itemList: [
      {
        type: 2,
        image_item: { aeskey: FIXTURE_KEY_HEX, media: cdnMedia('bad-cipher') },
      },
    ],
  })
  const decryptFailure = await resolveMediaItems(
    normalizeMessage(badCiphertext, { accountId: ACCOUNT }),
    {
      dshHome,
      accountId: ACCOUNT,
      fetch: plainFetch,
      now: () => FIXTURE_TIMESTAMP,
    },
  )
  assert.equal(decryptFailure.attachments.length, 0)
  assert.equal(decryptFailure.mediaErrors[0].error, 'DECRYPT_FAILED')

  const noMedia = makeMessage({
    id: 'msg-no-media',
    itemList: [{ type: 4, file_item: { file_name: 'missing.txt' } }],
  })
  const missingMedia = await resolveMediaItems(normalizeMessage(noMedia, { accountId: ACCOUNT }), {
    dshHome,
    accountId: ACCOUNT,
    now: () => FIXTURE_TIMESTAMP,
  })
  assert.equal(missingMedia.mediaErrors[0].error, 'MEDIA_MISSING')
})

test('an image without a key is downloaded as plain bytes', async (t) => {
  const dshHome = await makeTempHome(t)
  const raw = makeMessage({
    id: 'msg-plain-image',
    itemList: [
      {
        type: 2,
        image_item: { media: { encrypt_query_param: 'plain', full_url: 'https://cdn.example/plain' } },
      },
    ],
  })
  const resolved = await resolveMediaItems(normalizeMessage(raw, { accountId: ACCOUNT }), {
    dshHome,
    accountId: ACCOUNT,
    fetch: plainFetch,
    now: () => FIXTURE_TIMESTAMP,
  })

  assert.equal(resolved.attachments.length, 1)
  assert.equal(resolved.attachments[0].decrypted, false)
  assert.equal(resolved.attachments[0].mediaType, 'image/png')
  assert.deepEqual(await readFile(resolved.attachments[0].path), await readFixture('plaintext-image.bin'))
})

test('a malicious file name cannot escape the media directory', async (t) => {
  const dshHome = await makeTempHome(t)
  const raw = await fixtureMessage(0)
  const message = normalizeMessage(raw, { accountId: ACCOUNT })
  const resolved = await resolveMediaItems(message, {
    dshHome,
    accountId: ACCOUNT,
    fetch: fixtureFetch,
    transcodeVoice: async () => null,
    now: () => FIXTURE_TIMESTAMP,
  })

  const fileAttachment = resolved.attachments.find((attachment) => attachment.kind === 'file')
  const expectedDir = join(dshHome, 'weixin', 'media', ACCOUNT, EXPECTED_DATE)
  assert.equal(dirname(fileAttachment.path), expectedDir)
  assert.equal(basename(fileAttachment.path).includes('..'), false)
  assert.equal(basename(fileAttachment.path).endsWith('文档.pdf'), true)
  assert.deepEqual(await readdir(expectedDir).then((names) => names.sort()), [
    'fixture-msg-0001-2-image.png',
    'fixture-msg-0001-4-文档.pdf',
    'fixture-msg-0001-5-video.mp4',
  ])
})
