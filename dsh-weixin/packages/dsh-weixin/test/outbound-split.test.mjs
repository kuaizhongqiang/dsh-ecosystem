import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_TEXT_CHARS, splitText, textLength } from '../src/outbound/index.mjs'

function assertSegments(text, maxChars) {
  const segments = splitText(text, { maxChars })
  assert.equal(segments.join(''), text, 'split must not drop or reorder content')
  for (const segment of segments) {
    assert.ok(
      textLength(segment) <= maxChars,
      `segment is ${textLength(segment)} code points (max ${maxChars})`,
    )
  }
  return segments
}

function hasLoneSurrogate(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

test('short text is returned unchanged', () => {
  assert.deepEqual(splitText('hello'), ['hello'])
  assert.deepEqual(splitText('你好，世界'), ['你好，世界'])
  assert.deepEqual(splitText('a'.repeat(MAX_TEXT_CHARS)), ['a'.repeat(MAX_TEXT_CHARS)])
})

test('empty and non-string inputs', () => {
  assert.deepEqual(splitText(''), [])
  assert.throws(() => splitText(null), TypeError)
  assert.throws(() => splitText('abc', { maxChars: 0 }), TypeError)
  assert.throws(() => splitText('abc', { maxChars: 1.5 }), TypeError)
})

test('2,001 Chinese characters split into two exact code-point chunks', () => {
  const text = '中'.repeat(2001)
  const segments = assertSegments(text, 2000)
  assert.deepEqual(segments.map((segment) => textLength(segment)), [2000, 1])
})

test('paragraph boundary is preferred over newline and space', () => {
  const text = `${'x'.repeat(1998)}\n\n${'y'.repeat(5)}`
  const segments = assertSegments(text, 2000)
  assert.deepEqual(segments, [`${'x'.repeat(1998)}\n\n`, 'yyyyy'])
})

test('newline is used when there is no paragraph boundary', () => {
  const text = `${'x'.repeat(1995)}\n${'y'.repeat(10)}`
  const segments = assertSegments(text, 2000)
  assert.deepEqual(segments, [`${'x'.repeat(1995)}\n`, 'y'.repeat(10)])
})

test('space is used when there is no newline', () => {
  const text = `${'x'.repeat(1990)} ${'y'.repeat(20)}`
  const segments = assertSegments(text, 2000)
  assert.deepEqual(segments, [`${'x'.repeat(1990)} `, 'y'.repeat(20)])
})

test('mixed Chinese/English without separators hard-cuts by code point', () => {
  const text = `${'中文English'.repeat(300)}`
  const segments = assertSegments(text, 2000)
  assert.ok(segments.length > 1)
})

test('raw emoji are not split into half surrogate pairs', () => {
  const text = '😀'.repeat(2001)
  const segments = assertSegments(text, 2000)
  assert.equal(segments.length, 2)
  for (const segment of segments) assert.equal(hasLoneSurrogate(segment), false)
  assert.equal(textLength(segments[0]), 2000)
  assert.equal(textLength(segments[1]), 1)
})

test('ZWJ emoji families stay on one side of a hard cut', () => {
  const family = '👨‍👩‍👧‍👦'
  const text = family.repeat(300) // 2100 code points
  const segments = assertSegments(text, 2000)
  assert.equal(hasLoneSurrogate(segments.join('')), false)
  for (const segment of segments) {
    assert.equal(
      (segment.match(/👨‍👩‍👧‍👦/g) ?? []).length * textLength(family),
      textLength(segment),
      'a family must not be cut in the middle',
    )
  }
})

test('maxChars can be reduced for tests/host configuration', () => {
  const segments = assertSegments('abcdefghij', 4)
  assert.deepEqual(segments, ['abcd', 'efgh', 'ij'])
})
