import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MediaError,
  aesEcbPaddedSize,
  buildMediaItem,
  decryptAesEcb,
  downloadAndDecrypt,
  encryptAesEcb,
  parseAesKey,
  prepareUpload,
  uploadBufferToCdn,
  uploadMedia,
} from '../src/protocol/index.mjs'
import { readInboundFixture } from './protocol-helpers.mjs'

const KEY_HEX = '00112233445566778899aabbccddeeff'
const CDN_BASE = 'https://cdn.example.invalid/c2c'

async function fixtureBytes() {
  return {
    plaintext: await readInboundFixture('plaintext-image.bin'),
    ciphertext: await readInboundFixture('encrypted-image.bin'),
  }
}

test('AES-128-ECB round-trips and matches the committed inbound fixture', async () => {
  const key = Buffer.from(KEY_HEX, 'hex')
  const { plaintext, ciphertext } = await fixtureBytes()

  const encrypted = encryptAesEcb(plaintext, key)
  assert.deepEqual(encrypted, ciphertext)
  assert.deepEqual(decryptAesEcb(encrypted, key), plaintext)

  assert.equal(aesEcbPaddedSize(0), 16)
  assert.equal(aesEcbPaddedSize(1), 16)
  assert.equal(aesEcbPaddedSize(16), 32)
  assert.equal(aesEcbPaddedSize(plaintext.length), ciphertext.length)
})

test('parseAesKey accepts hex, base64(raw) and base64(hex)', () => {
  const key = Buffer.from(KEY_HEX, 'hex')
  assert.deepEqual(parseAesKey(KEY_HEX), key)
  assert.deepEqual(parseAesKey(key.toString('base64')), key)
  assert.deepEqual(parseAesKey(Buffer.from(KEY_HEX, 'utf8').toString('base64')), key)
  assert.throws(
    () => parseAesKey(''),
    (error) => error instanceof MediaError && error.code === 'MISSING_AES_KEY',
  )
  assert.throws(
    () => parseAesKey(Buffer.alloc(8, 1).toString('base64')),
    (error) => error instanceof MediaError && error.code === 'INVALID_AES_KEY',
  )
})

test('downloadAndDecrypt uses the CDN URL and enforces the size cap', async () => {
  const key = Buffer.from(KEY_HEX, 'hex')
  const { plaintext, ciphertext } = await fixtureBytes()
  const calls = []
  const fetch = async (url) => {
    calls.push(url)
    return new Response(ciphertext, { status: 200 })
  }

  const result = await downloadAndDecrypt({
    media: { encryptQueryParam: 'fixture-media' },
    aesKey: KEY_HEX,
    cdnBaseUrl: CDN_BASE,
    fetch,
  })
  assert.deepEqual(result, { buffer: plaintext, decrypted: true })
  assert.equal(
    calls[0],
    `${CDN_BASE}/download?encrypted_query_param=fixture-media`,
  )

  const plain = await downloadAndDecrypt({
    media: { encryptQueryParam: 'fixture-media' },
    cdnBaseUrl: CDN_BASE,
    fetch,
  })
  assert.deepEqual(plain, { buffer: ciphertext, decrypted: false })
  assert.deepEqual(decryptAesEcb(plain.buffer, key), plaintext)

  await assert.rejects(
    downloadAndDecrypt({
      media: { encryptQueryParam: 'fixture-media' },
      aesKey: KEY_HEX,
      cdnBaseUrl: CDN_BASE,
      maxBytes: 10,
      fetch,
    }),
    (error) => error instanceof MediaError && error.code === 'MEDIA_TOO_LARGE',
  )
})

test('uploadBufferToCdn encrypts, posts and returns x-encrypted-param', async () => {
  const key = Buffer.from(KEY_HEX, 'hex')
  const { plaintext } = await fixtureBytes()
  const calls = []
  const fetch = async (url, init = {}) => {
    calls.push({ url, init })
    return new Response(null, {
      status: 200,
      headers: { 'x-encrypted-param': 'fixture-download-param' },
    })
  }

  const result = await uploadBufferToCdn({
    buffer: plaintext,
    uploadFullUrl: `${CDN_BASE}/upload?fixture=1`,
    filekey: 'fixture-filekey',
    aeskey: key,
    fetch,
    sleep: async () => {},
  })
  assert.deepEqual(result, {
    downloadParam: 'fixture-download-param',
    ciphertextSize: 64,
  })
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['Content-Type'], 'application/octet-stream')
  assert.deepEqual(decryptAesEcb(Buffer.from(calls[0].init.body), key), plaintext)
})

test('uploadBufferToCdn fails fast on 4xx and retries 5xx', async () => {
  const key = Buffer.from(KEY_HEX, 'hex')
  const { plaintext } = await fixtureBytes()
  let calls = 0
  const clientError = async () => {
    calls += 1
    return new Response('bad', {
      status: 400,
      headers: { 'x-error-message': 'fixture bad request' },
    })
  }
  await assert.rejects(
    uploadBufferToCdn({
      buffer: plaintext,
      uploadParam: 'fixture-param',
      filekey: 'fixture-filekey',
      cdnBaseUrl: CDN_BASE,
      aeskey: key,
      fetch: clientError,
      sleep: async () => {},
    }),
    (error) => error instanceof MediaError && error.code === 'CDN_UPLOAD_CLIENT_ERROR',
  )
  assert.equal(calls, 1)

  calls = 0
  const retrying = async () => {
    calls += 1
    if (calls === 1) return new Response('retry', { status: 503 })
    return new Response(null, {
      status: 200,
      headers: { 'x-encrypted-param': 'fixture-param-2' },
    })
  }
  const result = await uploadBufferToCdn({
    buffer: plaintext,
    uploadParam: 'fixture-param',
    filekey: 'fixture-filekey',
    cdnBaseUrl: CDN_BASE,
    aeskey: key,
    fetch: retrying,
    sleep: async () => {},
  })
  assert.equal(calls, 2)
  assert.equal(result.downloadParam, 'fixture-param-2')

  calls = 0
  const missingHeader = async () => {
    calls += 1
    return new Response(null, { status: 200 })
  }
  await assert.rejects(
    uploadBufferToCdn({
      buffer: plaintext,
      uploadParam: 'fixture-param',
      filekey: 'fixture-filekey',
      cdnBaseUrl: CDN_BASE,
      aeskey: key,
      fetch: missingHeader,
      sleep: async () => {},
    }),
    (error) => error instanceof MediaError && error.code === 'CDN_UPLOAD_MISSING_PARAM',
  )
  assert.equal(calls, 3)
})

test('prepareUpload computes md5, padded size and key material', () => {
  const randomBytes = (size) => {
    assert.equal(size, 16)
    return Buffer.from((randomBytes.calls += 1) === 1 ? 'aa'.repeat(16) : 'bb'.repeat(16), 'hex')
  }
  randomBytes.calls = 0
  const prepared = prepareUpload(Buffer.from('hello'), { randomBytes })
  assert.equal(prepared.filekey, 'aa'.repeat(16))
  assert.equal(prepared.aeskeyHex, 'bb'.repeat(16))
  assert.equal(prepared.rawsize, 5)
  assert.equal(prepared.rawfilemd5, '5d41402abc4b2a76b9719d911017c592')
  assert.equal(prepared.filesize, 16)
})

test('uploadMedia sends getuploadurl fields and uploads the ciphertext', async () => {
  const { plaintext } = await fixtureBytes()
  const uploads = []
  const requests = []
  const api = {
    async getUploadUrl(request) {
      requests.push(request)
      return { ret: 0, upload_full_url: `${CDN_BASE}/upload?fixture=1` }
    },
  }
  const fetch = async (url, init = {}) => {
    uploads.push({ url, init })
    return new Response(null, {
      status: 200,
      headers: { 'x-encrypted-param': 'fixture-download-param' },
    })
  }

  const upload = await uploadMedia({
    api,
    account: { id: 'acct-1' },
    buffer: plaintext,
    fileName: 'fixture.png',
    toUserId: 'fixture-user@im.wechat',
    itemType: 2,
    cdnBaseUrl: CDN_BASE,
    fetch,
  })

  assert.equal(upload.fileSize, plaintext.length)
  assert.equal(upload.fileSizeCiphertext, 64)
  assert.equal(upload.downloadEncryptedQueryParam, 'fixture-download-param')
  assert.match(upload.aeskey, /^[0-9a-f]{32}$/)
  assert.deepEqual(decryptAesEcb(Buffer.from(uploads[0].init.body), Buffer.from(upload.aeskey, 'hex')), plaintext)
  assert.deepEqual(requests[0], {
    account: { id: 'acct-1' },
    filekey: upload.filekey,
    media_type: 1,
    to_user_id: 'fixture-user@im.wechat',
    rawsize: plaintext.length,
    rawfilemd5: '4e35aa5c0c5b112c9c0d187504a37257',
    filesize: 64,
    no_need_thumb: true,
    aeskey: upload.aeskey,
  })
})

test('buildMediaItem encodes aes_key as base64(hex) and uses the right sizes', async () => {
  const { plaintext } = await fixtureBytes()
  const upload = {
    filekey: 'fixture-filekey',
    downloadEncryptedQueryParam: 'fixture-download-param',
    aeskey: 'bb'.repeat(16),
    fileSize: plaintext.length,
    fileSizeCiphertext: 64,
  }

  const image = buildMediaItem({ itemType: 2, upload })
  assert.equal(image.type, 2)
  assert.equal(image.image_item.media.encrypt_query_param, 'fixture-download-param')
  assert.equal(
    image.image_item.media.aes_key,
    Buffer.from(upload.aeskey, 'utf8').toString('base64'),
  )
  assert.deepEqual(parseAesKey(image.image_item.media.aes_key), Buffer.from(upload.aeskey, 'hex'))
  assert.equal(image.image_item.media.encrypt_type, 1)
  assert.equal(image.image_item.mid_size, 64)

  const video = buildMediaItem({ itemType: 5, upload })
  assert.equal(video.video_item.video_size, 64)

  const file = buildMediaItem({ itemType: 4, upload, fileName: 'C:\\tmp\\fixture.pdf' })
  assert.equal(file.file_item.file_name, 'fixture.pdf')
  assert.equal(file.file_item.len, String(plaintext.length))

  assert.throws(
    () => buildMediaItem({ itemType: 99, upload }),
    (error) => error instanceof MediaError && error.code === 'UNSUPPORTED_MEDIA_TYPE',
  )
})
