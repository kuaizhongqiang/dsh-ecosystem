/**
 * Text splitting for the iLink outbound path (issue #71).
 *
 * The implementation lives in the protocol layer (`src/protocol/text.mjs`,
 * issue #67) because the 2,000-code-point limit is a wire constraint; this
 * module re-exports it so existing outbound imports keep working.
 */

export { MAX_TEXT_CHARS, splitText, textLength } from '../protocol/text.mjs'
