/**
 * Text splitting for the iLink wire limit (issue #67; original home #71).
 *
 * Weixin accepts roughly 2,000 characters per text message (002 §3), so long
 * replies are split with an intentionally simple, predictable rule:
 * paragraph (`\n\n`) → newline (`\n`) → space → hard cut. The split is done on
 * Unicode code points, never on UTF-16 code units or bytes, and a hard cut is
 * moved back off combining marks / ZWJ sequences so emoji stay intact.
 *
 * The outbound sender re-exports this module (`src/outbound/split.mjs`) so the
 * wire limit has exactly one implementation.
 *
 * Invariant: `splitText(text).join('') === text` (no content is dropped).
 * The empty string maps to an empty array; whitespace-only segments are the
 * caller's concern (`sendText` skips them).
 */

export const MAX_TEXT_CHARS = 2000

const NEWLINE = 0x0a
const SPACE = 0x20
const ZWJ = 0x200d
const MARK = /\p{Mark}/u

const BOUNDARY_PATTERNS = Object.freeze([
  Object.freeze([NEWLINE, NEWLINE]),
  Object.freeze([NEWLINE]),
  Object.freeze([SPACE]),
])

/**
 * Split `text` into segments of at most `maxChars` code points.
 *
 * @param {string} text
 * @param {{ maxChars?: number }} [options]
 * @returns {string[]}
 */
export function splitText(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('splitText(text) requires a string')
  const { maxChars = MAX_TEXT_CHARS } = options
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0) {
    throw new TypeError('maxChars must be a positive integer')
  }

  const codePoints = Array.from(text)
  if (codePoints.length === 0) return []
  if (codePoints.length <= maxChars) return [text]

  const segments = []
  let start = 0
  while (start < codePoints.length) {
    const limit = start + maxChars
    if (limit >= codePoints.length) {
      segments.push(codePoints.slice(start).join(''))
      break
    }

    let cut = findBoundary(codePoints, start, limit)
    if (cut <= start) cut = safeHardCut(codePoints, start, limit)
    segments.push(codePoints.slice(start, cut).join(''))
    start = cut
  }
  return segments
}

/** Last preferred boundary (end index, exclusive) inside [start, limit). */
function findBoundary(codePoints, start, limit) {
  for (const pattern of BOUNDARY_PATTERNS) {
    const earliest = limit - pattern.length
    for (let at = earliest; at >= start; at -= 1) {
      let matches = true
      for (let offset = 0; offset < pattern.length; offset += 1) {
        if (codePoints[at + offset]?.codePointAt(0) !== pattern[offset]) {
          matches = false
          break
        }
      }
      if (matches) return at + pattern.length
    }
  }
  return -1
}

/**
 * Hard cut at `limit`, moved back while the boundary would split a grapheme
 * cluster. A single cluster longer than `maxChars` is cut as a last resort so
 * the hard 2,000-character limit still wins.
 */
function safeHardCut(codePoints, start, limit) {
  let cut = limit
  while (cut > start + 1 && isGraphemeContinuation(codePoints, cut)) cut -= 1
  return cut
}

function isGraphemeContinuation(codePoints, index) {
  const character = codePoints[index]
  if (character === undefined) return false
  const codePoint = character.codePointAt(0)
  if (codePoint === ZWJ) return true
  if (codePoint >= 0xfe00 && codePoint <= 0xfe0f) return true
  if (codePoint >= 0xe0100 && codePoint <= 0xe01ef) return true
  if (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) return true // emoji skin tones
  if (codePoint >= 0xe0020 && codePoint <= 0xe007f) return true // tag characters
  if (isRegionalIndicator(codePoint) && isRegionalIndicator(codePoints[index - 1]?.codePointAt(0))) {
    return true
  }
  if (MARK.test(character)) return true
  return codePoints[index - 1]?.codePointAt(0) === ZWJ
}

function isRegionalIndicator(codePoint) {
  return codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff
}

/** Code-point length helper (the unit used by the 2,000-char limit). */
export function textLength(text) {
  return typeof text === 'string' ? Array.from(text).length : 0
}
