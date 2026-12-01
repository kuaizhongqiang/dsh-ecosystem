/** Shared test helpers for the inbound module. No network access. */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
export const FIXTURE_KEY_HEX = '00112233445566778899aabbccddeeff'
export const FIXTURE_TIMESTAMP = 1796000000000

export async function readFixture(name) {
  return readFile(join(FIXTURE_DIR, name))
}

export async function readFixtureJson(name) {
  return JSON.parse(await readFile(join(FIXTURE_DIR, name), 'utf8'))
}

/** fetch stub: every URL returns the committed encrypted fixture bytes. */
export async function fixtureFetch() {
  const bytes = await readFixture('encrypted-image.bin')
  return new Response(bytes, {
    status: 200,
    headers: { 'content-type': 'application/octet-stream' },
  })
}

/** fetch stub returning raw plaintext bytes (for no-key image tests). */
export async function plainFetch() {
  const bytes = await readFixture('plaintext-image.bin')
  return new Response(bytes, { status: 200 })
}

export async function makeTempHome(context) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-weixin-inbound-'))
  context.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

export function makeCursor() {
  const committed = []
  return {
    committed,
    async set(buffer) {
      committed.push(buffer)
    },
  }
}

export function makeLogger() {
  const lines = []
  return {
    lines,
    log(level, message) {
      lines.push({ level, message })
    },
  }
}

/** Build one media-bearing message; override fields per test. */
export function makeMessage(overrides = {}) {
  const {
    id = 'msg-1',
    itemList = [{ type: 1, text_item: { text: 'hello' } }],
    timestamp = FIXTURE_TIMESTAMP,
    messageType = 1,
    ...rest
  } = overrides
  return {
    message_id: id,
    message_type: messageType,
    from_user_id: 'fixture-user@im.wechat',
    to_user_id: 'fixture-bot@im.bot',
    create_time_ms: timestamp,
    context_token: 'fixture-context-token',
    item_list: itemList,
    ...rest,
  }
}

/** CDN media payload used by inline test messages. */
export function cdnMedia(encryptQueryParam = 'fixture-image', fullUrl) {
  return {
    encrypt_query_param: encryptQueryParam,
    aes_key: Buffer.from(FIXTURE_KEY_HEX).toString('base64'),
    ...(fullUrl === undefined
      ? {
          full_url: `https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=${encryptQueryParam}`,
        }
      : { full_url: fullUrl }),
  }
}
