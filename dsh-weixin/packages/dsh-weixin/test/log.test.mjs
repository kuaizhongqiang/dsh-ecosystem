import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { REDACTED, createLogger, maskPeer, redactText, redactValue } from '../src/log.mjs'

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-log-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('redactText masks authorization, tokens, QR material and peer middles', () => {
  const text = redactText(
    [
      'Authorization: Bearer abc.def.ghi',
      'bot_token=1234567890abcdef',
      'context_token: "ctx-secret"',
      'X-WECHAT-UIN: MQ==',
      'qrcode_img_content=https://weixin.qq.com/x?qrcode=SECRET',
      'ilink_user_id=o9cq1234567890@im.wechat',
      'contact o9cq807tabcdef@im.wechat now',
      'sk-1234567890abcdef',
      '-----BEGIN PRIVATE KEY-----',
      'secretmaterial',
      '-----END PRIVATE KEY-----',
    ].join('\n'),
  )
  for (const secret of [
    'abc.def.ghi',
    '1234567890abcdef',
    'ctx-secret',
    'MQ==',
    'SECRET',
    'o9cq1234567890@im.wechat',
    'o9cq807tabcdef@im.wechat',
    'sk-1234567890abcdef',
    'secretmaterial',
  ]) {
    assert.equal(text.includes(secret), false, `leaked ${secret}: ${text}`)
  }
  assert.ok(text.includes(REDACTED))
  // The short prefix and the domain remain useful for diagnostics.
  assert.ok(text.includes('o9cq***@im.wechat'))
})

test('redactValue removes secret-keyed fields and error stacks', () => {
  const value = redactValue({
    token: 'abc',
    nested: { botToken: 'def', note: 'ok', authorization: 'Bearer xyz' },
    list: [{ qrcode: 'qr-secret', text: 'hello' }],
    error: Object.assign(new Error('failed with Bearer abcd'), { stack: 'Authorization: Bearer hi' }),
  })
  assert.equal(value.token, REDACTED)
  assert.equal(value.nested.botToken, REDACTED)
  assert.equal(value.nested.authorization, REDACTED)
  assert.equal(value.list[0].qrcode, REDACTED)
  assert.equal(value.list[0].text, 'hello')
  assert.equal(value.error.stack, undefined)
  assert.equal(String(value.error.message).includes('abcd'), false)
})

test('maskPeer keeps only a short local prefix', () => {
  assert.equal(maskPeer('o9cq807tabcdef@im.wechat'), 'o9cq***@im.wechat')
  assert.equal(maskPeer('plain'), 'plain')
})

test('createLogger writes redacted JSONL with 0600 permissions', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'weixin', 'logs', 'app.jsonl')
  const logger = createLogger({ file, level: 'debug', now: () => 1796000000000 })
  logger('info', 'token=supersecret', { botToken: 'another-secret', peer: 'o9cq1234567@im.wechat' })
  logger.warn('Authorization: Bearer abcd')
  logger.debug('debug line')
  await logger.flush()

  const body = await readFile(file, 'utf8')
  assert.equal(body.includes('supersecret'), false)
  assert.equal(body.includes('another-secret'), false)
  assert.equal(body.includes('abcd'), false)
  assert.equal(body.includes('o9cq1234567@im.wechat'), false)
  assert.ok(body.includes('debug line'))
  const mode = (await stat(file)).mode & 0o777
  assert.equal(mode, 0o600)
  const records = body
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(records[0].msg, 'token=***')
  assert.equal(records[0].meta.botToken, REDACTED)
})

test('logger level filters records and close stops writes', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'app.jsonl')
  const records = []
  const logger = createLogger({ file, level: 'warn', onRecord: (record) => records.push(record) })
  logger.info('hidden')
  logger.warn('shown')
  await logger.close()
  await logger('error', 'after close')
  assert.deepEqual(records.map((record) => record.msg), ['shown'])
})
