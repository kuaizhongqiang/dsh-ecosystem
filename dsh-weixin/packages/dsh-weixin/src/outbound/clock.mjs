/** Clock seam so outbound timing is testable without real waits. */

/**
 * @returns {{
 *   now: () => number,
 *   setTimeout: (fn: () => void, ms: number) => unknown,
 *   clearTimeout: (handle: unknown) => void,
 *   sleep: (ms: number) => Promise<void>,
 * }}
 */
export function createSystemClock() {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}

export function assertClock(clock) {
  if (
    !clock ||
    typeof clock.now !== 'function' ||
    typeof clock.setTimeout !== 'function' ||
    typeof clock.clearTimeout !== 'function' ||
    typeof clock.sleep !== 'function'
  ) {
    throw new TypeError('clock must provide now/setTimeout/clearTimeout/sleep')
  }
  return clock
}
