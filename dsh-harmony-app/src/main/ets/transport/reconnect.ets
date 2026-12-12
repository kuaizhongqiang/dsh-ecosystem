/**
 * Reconnect policy (design §7): 3s → 60s exponential backoff; a network switch
 * or app foreground resets it and reconnects immediately.
 */
export class Backoff {
  private attempt: number = 0
  private readonly baseMs: number
  private readonly maxMs: number

  /**
   * @param baseMs - first delay (default 3000).
   * @param maxMs - ceiling (default 60000).
   */
  constructor(baseMs: number = 3000, maxMs: number = 60000) {
    this.baseMs = baseMs
    this.maxMs = maxMs
  }

  /**
   * Delay before the next attempt and advance the counter.
   * @returns delay in milliseconds.
   */
  next(): number {
    const exponent: number = Math.min(this.attempt, 5)
    const delay: number = Math.min(this.baseMs * Math.pow(2, exponent), this.maxMs)
    this.attempt = this.attempt + 1
    return delay
  }

  /** Reset after a successful connection or a network change. */
  reset(): void {
    this.attempt = 0
  }

  /** @returns the current attempt count (diagnostics only). */
  attempts(): number {
    return this.attempt
  }
}
