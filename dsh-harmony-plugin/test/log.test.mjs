import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { REDACTED, createLogger, redactText } from '../src/log.mjs'

test('launch tokens in a query are redacted', () => {
  const out = redactText('dsh web: https://dsh.example/?token=abc123&x=1')
  assert.equal(out.includes('abc123'), false)
  assert.match(out, /token=\*\*\*/)
})

test('the pairing fragment is redacted', () => {
  const out = redactText('scan https://dsh.example/?token=t#dsh-harmony-v3=eyJ2IjozfQ')
  assert.equal(out.includes('eyJ2IjozfQ'), false)
  assert.match(out, /#dsh-harmony-v3=\*\*\*/)
})

test('dsh session cookies and headers are redacted', () => {
  assert.equal(redactText('dsh-auth-PmFzZ2V0=-signed.value').includes('signed.value'), false)
  const header = redactText('Cookie: dsh-auth-abc=secret-value; other=1')
  assert.equal(header.includes('secret-value'), false)
  assert.match(header, /Cookie: \*\*\*/)
  assert.equal(redactText('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop'), false)
})

test('key/value secrets are redacted, ordinary text is not', () => {
  const out = redactText('launch token: "supersecret" and status: waiting')
  assert.equal(out.includes('supersecret'), false)
  assert.match(out, /waiting/)
  assert.equal(redactText('slot-abc 状态：waiting').includes('waiting'), true)
})

test('redaction is idempotent', () => {
  const once = redactText('?token=abc123')
  assert.equal(redactText(once), once)
})

test('logger redacts messages and meta keys, and writes JSONL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-harmony-log-'))
  try {
    const file = join(dir, 'harmony', 'harmony.log')
    const log = createLogger({ file, level: 'debug' })
    log('info', 'pairing url https://dsh.example/?token=abc123#dsh-harmony-v3=ticket', {
      token: 'abc123',
      slotIdPrefix: 'slot-abc',
      qrUrl: 'https://dsh.example/?token=abc123',
    })
    await log.flush()
    const raw = await readFile(file, 'utf8')
    assert.equal(raw.includes('abc123'), false)
    assert.equal(raw.includes('ticket'), false)
    const record = JSON.parse(raw.trim())
    assert.equal(record.level, 'info')
    assert.equal(record.meta.token, REDACTED)
    assert.equal(record.meta.qrUrl, REDACTED)
    assert.equal(record.meta.slotIdPrefix, 'slot-abc')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

test('silent level drops everything', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-harmony-log-'))
  try {
    const file = join(dir, 'harmony.log')
    const log = createLogger({ file, level: 'silent' })
    log('error', 'boom')
    await log.flush()
    await assert.rejects(() => readFile(file, 'utf8'), /ENOENT/)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})
