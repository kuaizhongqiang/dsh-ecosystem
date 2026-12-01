/** Offline tests for outbound media upload (issue #72, 002 §4.2). */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_MAX_MEDIA_BYTES,
  MediaError,
  createOutboundMedia,
  fileNameFromUrl,
  parseMediaUrl,
  uploadFile,
  uploadImage,
  uploadVideo,
} from '../src/outbound/media.mjs'
import { decryptAesEcb } from '../src/protocol/cdn.mjs'

const PEER = 'o9cq-peer@im.wechat'
const ACCOUNT = { id: 'acct-1' }
const CDN_BASE = 'https://cdn.example/c2c'
const UPLOAD_URL = `${CDN_BASE}/upload?fixture=1`
const FIXTURE_DIR = new URL('./fixtures/', import.meta.url)

const plaintext = await readFile(new URL('plaintext-image.bin', FIXTURE_DIR))
const ciphertext = await readFile(new URL('encrypted-image.bin', FIXTURE_DIR))
const keyHex = (await readFile(new URL('encrypted-image.key.txt', FIXTURE_DIR), 'utf8')).trim()
const key = Buffer.from(keyHex, 'hex')
const EXPECTED_MD5 = createHash('md5').update(plaintext).digest('hex')

function mediaError(code) {
  return (error) => {
    assert.equal(error instanceof MediaError, true)
    assert.equal(error.code, code)
    return true
  }
}

/** Deterministic filekey then the fixed fixture aeskey (prepareUpload order). */
function fixedRandomBytes(calls = { count: 0 }) {
  const fn = (size) => {
    assert.equal(size, 16)
    fn.count += 1
    return fn.count === 1 ? Buffer.from('11'.repeat(16), 'hex') : key
  }
  fn.count = calls.count
  return fn
}

function fakeApi({ uploadFullUrl = UPLOAD_URL, uploadParam, ret = 0 } = {}) {
  const calls = { uploadUrl: [] }
  return {
    calls,
    async getUploadUrl(request) {
      calls.uploadUrl.push(request)
      return {
        ret,
        ...(uploadFullUrl === undefined ? {} : { upload_full_url: uploadFullUrl }),
        ...(uploadParam === undefined ? {} : { upload_param: uploadParam }),
      }
    },
  }
}

/**
 * Fetch mock: any request to `sourceUrl` returns `sourceBytes`; everything else
 * is treated as the CDN upload endpoint and echoes `x-encrypted-param`.
 */
function fakeFetch({
  sourceUrl,
  sourceBytes = plaintext,
  downloadParam = 'fixture-download-param',
} = {}) {
  const calls = []
  const fetch = async (url, init = {}) => {
    const href = String(url)
    calls.push({ url: href, init })
    if (sourceUrl !== undefined && href === sourceUrl) {
      return new Response(sourceBytes, {
        status: 200,
        headers: { 'content-length': String(sourceBytes.length) },
      })
    }
    return new Response(null, {
      status: 200,
      headers: { 'x-encrypted-param': downloadParam },
    })
  }
  return { fetch, calls }
}

function uploadCalls(fetchCalls) {
  return fetchCalls.filter((call) => call.init.method === 'POST')
}

async function makeTempFile(t, name, bytes = plaintext) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-outbound-media-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const path = join(dir, name)
  await writeFile(path, bytes)
  return path
}

test('uploadImage builds a type-2 item, POSTs PKCS7 ciphertext and round-trips the fixed key', async () => {
  const api = fakeApi()
  const { fetch, calls } = fakeFetch()
  const item = await uploadImage({
    api,
    account: ACCOUNT,
    toUserId: PEER,
    buffer: plaintext,
    cdnBaseUrl: CDN_BASE,
    fetch,
    randomBytes: fixedRandomBytes(),
  })

  assert.deepEqual(api.calls.uploadUrl, [
    {
      account: ACCOUNT,
      filekey: '11'.repeat(16),
      media_type: 1,
      to_user_id: PEER,
      rawsize: plaintext.length,
      rawfilemd5: EXPECTED_MD5,
      filesize: 64,
      no_need_thumb: true,
      aeskey: keyHex,
    },
  ])

  const uploads = uploadCalls(calls)
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].url, UPLOAD_URL)
  assert.equal(uploads[0].init.method, 'POST')
  assert.equal(uploads[0].init.headers['Content-Type'], 'application/octet-stream')
  const body = Buffer.from(uploads[0].init.body)
  assert.equal(body.length, 64)
  // Fixed aeskey fixture: the wire ciphertext is byte-identical to the inbound
  // fixture, and decrypting it returns the original plaintext.
  assert.deepEqual(body, ciphertext)
  assert.deepEqual(decryptAesEcb(body, key), plaintext)

  assert.equal(item.type, 2)
  assert.equal(item.image_item.media.encrypt_query_param, 'fixture-download-param')
  assert.equal(item.image_item.media.aes_key, Buffer.from(keyHex, 'utf8').toString('base64'))
  assert.notEqual(item.image_item.media.aes_key, key.toString('base64'))
  assert.equal(item.image_item.media.encrypt_type, 1)
  assert.equal(item.image_item.mid_size, 64)
})

test('uploadVideo uploads media_type 2 and uses the padded size', async () => {
  const api = fakeApi()
  const { fetch, calls } = fakeFetch({ downloadParam: 'video-param' })
  const item = await uploadVideo({
    api,
    account: ACCOUNT,
    toUserId: PEER,
    buffer: plaintext,
    cdnBaseUrl: CDN_BASE,
    fetch,
    randomBytes: fixedRandomBytes(),
  })

  assert.equal(api.calls.uploadUrl[0].media_type, 2)
  assert.equal(uploadCalls(calls).length, 1)
  assert.equal(item.type, 5)
  assert.equal(item.video_item.media.encrypt_query_param, 'video-param')
  assert.equal(item.video_item.media.aes_key, Buffer.from(keyHex, 'utf8').toString('base64'))
  assert.equal(item.video_item.video_size, 64)
})

test('uploadFile uploads media_type 3 with basename, plaintext len and safe names', async (t) => {
  const path = await makeTempFile(t, 'plaintext-image.bin')
  const api = fakeApi()
  const { fetch } = fakeFetch({ downloadParam: 'file-param' })
  const item = await uploadFile({
    api,
    account: ACCOUNT,
    toUserId: PEER,
    filePath: path,
    cdnBaseUrl: CDN_BASE,
    fetch,
    randomBytes: fixedRandomBytes(),
  })

  assert.equal(api.calls.uploadUrl[0].media_type, 3)
  assert.equal(api.calls.uploadUrl[0].rawsize, plaintext.length)
  assert.equal(item.type, 4)
  assert.equal(item.file_item.media.encrypt_query_param, 'file-param')
  assert.equal(item.file_item.file_name, 'plaintext-image.bin')
  assert.equal(item.file_item.len, String(plaintext.length))

  const explicit = await uploadFile({
    api: fakeApi(),
    toUserId: PEER,
    filePath: path,
    fileName: 'C:\\tmp\\报告 v1.pdf',
    cdnBaseUrl: CDN_BASE,
    fetch: fakeFetch().fetch,
    randomBytes: fixedRandomBytes(),
  })
  assert.equal(explicit.file_item.file_name, '报告 v1.pdf')
})

test('a URL source is downloaded once with the size cap, then uploaded', async () => {
  const sourceUrl = 'https://example.com/attachments/report.PDF?token=x'
  const api = fakeApi()
  const { fetch, calls } = fakeFetch({ sourceUrl, downloadParam: 'url-param' })
  const item = await uploadFile({
    api,
    toUserId: PEER,
    url: sourceUrl,
    cdnBaseUrl: CDN_BASE,
    fetch,
    randomBytes: fixedRandomBytes(),
  })

  assert.equal(calls[0].url, sourceUrl)
  assert.equal(calls[0].init.method, undefined)
  assert.equal(uploadCalls(calls).length, 1)
  assert.deepEqual(decryptAesEcb(Buffer.from(uploadCalls(calls)[0].init.body), key), plaintext)
  assert.equal(item.file_item.file_name, 'report.PDF')
  assert.equal(item.file_item.len, String(plaintext.length))
})

test('oversized buffers and URL content lengths are rejected before upload', async () => {
  const api = fakeApi()
  const { fetch, calls } = fakeFetch()
  await assert.rejects(
    () =>
      uploadImage({
        api,
        toUserId: PEER,
        buffer: plaintext,
        maxBytes: 10,
        fetch,
      }),
    mediaError('MEDIA_TOO_LARGE'),
  )
  assert.equal(api.calls.uploadUrl.length, 0)
  assert.equal(calls.length, 0)

  const urlApi = fakeApi()
  await assert.rejects(
    () =>
      uploadImage({
        api: urlApi,
        toUserId: PEER,
        url: 'https://example.com/huge.png',
        maxBytes: 10,
        fetch: fakeFetch({ sourceUrl: 'https://example.com/huge.png' }).fetch,
      }),
    mediaError('MEDIA_TOO_LARGE'),
  )
  assert.equal(urlApi.calls.uploadUrl.length, 0)

  assert.equal(DEFAULT_MAX_MEDIA_BYTES, 25 * 1024 * 1024)
})

test('source validation rejects missing/ambiguous sources and non-files', async (t) => {
  const api = fakeApi()
  const fetch = fakeFetch().fetch
  await assert.rejects(
    () => uploadImage({ api, toUserId: PEER, fetch }),
    mediaError('MEDIA_SOURCE_INVALID'),
  )
  await assert.rejects(
    () => uploadImage({ api, toUserId: PEER, buffer: plaintext, url: 'https://x/y.png', fetch }),
    mediaError('MEDIA_SOURCE_INVALID'),
  )
  await assert.rejects(
    () => uploadFile({ api, toUserId: PEER, path: '/does/not/exist.png', fetch }),
    mediaError('MEDIA_NOT_FOUND'),
  )
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-outbound-dir-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  await assert.rejects(
    () => uploadFile({ api, toUserId: PEER, path: dir, fetch }),
    mediaError('MEDIA_NOT_A_FILE'),
  )
})

test('upload_param fallback builds the CDN POST URL', async () => {
  const api = fakeApi({ uploadFullUrl: null, uploadParam: 'p aram+value' })
  const { fetch, calls } = fakeFetch()
  await uploadImage({
    api,
    toUserId: PEER,
    buffer: plaintext,
    cdnBaseUrl: CDN_BASE,
    fetch,
    randomBytes: fixedRandomBytes(),
  })

  const uploads = uploadCalls(calls)
  assert.equal(uploads.length, 1)
  const url = new URL(uploads[0].url)
  assert.equal(`${url.origin}${url.pathname}`, `${CDN_BASE}/upload`)
  assert.equal(url.searchParams.get('encrypted_query_param'), 'p aram+value')
  assert.equal(url.searchParams.get('filekey'), '11'.repeat(16))
})

test('createOutboundMedia binds transport defaults and allows per-call overrides', async () => {
  const api = fakeApi()
  const media = createOutboundMedia({
    api,
    account: ACCOUNT,
    toUserId: PEER,
    cdnBaseUrl: CDN_BASE,
    fetch: fakeFetch().fetch,
    randomBytes: fixedRandomBytes(),
  })
  const item = await media.uploadImage({ buffer: plaintext })
  assert.equal(item.type, 2)
  assert.equal(api.calls.uploadUrl[0].to_user_id, PEER)

  const other = await media.uploadVideo({ buffer: plaintext, toUserId: 'other@im.wechat' })
  assert.equal(other.type, 5)
  assert.equal(api.calls.uploadUrl[1].to_user_id, 'other@im.wechat')
})

test('parseMediaUrl only accepts credential-free http(s) and fileNameFromUrl decodes', () => {
  assert.equal(parseMediaUrl('https://example.com/a/b.png').href, 'https://example.com/a/b.png')
  assert.throws(() => parseMediaUrl('file:///etc/passwd'), mediaError('MEDIA_URL_INVALID'))
  assert.throws(() => parseMediaUrl('ftp://example.com/a.png'), mediaError('MEDIA_URL_INVALID'))
  assert.throws(() => parseMediaUrl('https://user:pass@example.com/a.png'), mediaError('MEDIA_URL_INVALID'))
  assert.equal(fileNameFromUrl('https://example.com/a/%E6%8A%A5%E5%91%8A.pdf?x=1'), '报告.pdf')
  assert.equal(fileNameFromUrl('https://example.com/a/'), 'media.bin')
})
