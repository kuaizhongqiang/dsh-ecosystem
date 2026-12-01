import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const PROTOCOL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'protocol')
const QR_STATUSES = [
  'wait',
  'scaned',
  'need_verifycode',
  'verify_code_blocked',
  'scaned_but_redirect',
  'expired',
  'binded_redirect',
  'confirmed',
]

test('the vendored protocol has no openclaw imports and no console logging', async () => {
  const files = (await readdir(PROTOCOL_DIR)).filter((name) => name.endsWith('.mjs'))
  assert.ok(files.length >= 8)
  for (const name of files) {
    const source = await readFile(join(PROTOCOL_DIR, name), 'utf8')
    assert.equal(
      /(?:from|import\s*\()\s*['"]openclaw(?:\/|['"])/.test(source),
      false,
      `${name} must not import openclaw`,
    )
    assert.equal(/console\.(?:log|info|warn|error)/.test(source), false, `${name} must not console.log`)
  }
})

test('LICENSE and NOTICE preserve the upstream source', async () => {
  const license = await readFile(join(PROTOCOL_DIR, 'LICENSE'), 'utf8')
  const notice = await readFile(join(PROTOCOL_DIR, 'NOTICE.md'), 'utf8')
  assert.match(license, /Tencent/)
  assert.match(license, /MIT/)
  assert.match(notice, /@tencent-weixin\/openclaw-weixin/)
  assert.match(notice, /2\.4\.10/)
  assert.match(notice, /c6643f6f0ac03574eb126f2d69569ea4267cc3c6/)
  assert.match(notice, /sha512-qCN7rFtBK5BO/)
})

test('the QR fixture covers all eight documented statuses', async () => {
  const fixture = JSON.parse(
    await readFile(
      join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'protocol', 'qr-status.json'),
      'utf8',
    ),
  )
  assert.deepEqual(Object.keys(fixture).sort(), [...QR_STATUSES].sort())
})
