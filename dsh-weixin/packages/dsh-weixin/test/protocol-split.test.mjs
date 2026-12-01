import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_TEXT_CHARS, splitText, textLength } from '../src/protocol/index.mjs'
import { splitText as outboundSplitText } from '../src/outbound/index.mjs'

function hasLoneSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

test('the protocol layer is the single text-splitting implementation', () => {
  assert.equal(splitText, outboundSplitText)
  assert.equal(MAX_TEXT_CHARS, 2000)
})

test('splitText keeps content, respects the code-point limit and emoji clusters', () => {
  const text = `${'段落。'.repeat(800)}\n\n${'emoji 👨‍👩‍👧‍👦 '.repeat(300)}`
  const segments = splitText(text, { maxChars: MAX_TEXT_CHARS })
  assert.equal(segments.join(''), text)
  for (const segment of segments) {
    assert.ok(textLength(segment) <= MAX_TEXT_CHARS)
    assert.equal(hasLoneSurrogate(segment), false)
  }
})

test('splitText prefers paragraph boundaries and handles empty input', () => {
  const first = 'a'.repeat(1500)
  const second = 'b'.repeat(1500)
  const segments = splitText(`${first}\n\n${second}`, { maxChars: 2000 })
  assert.deepEqual(segments, [`${first}\n\n`, second])
  assert.deepEqual(splitText(''), [])
  assert.throws(() => splitText(null), TypeError)
})
