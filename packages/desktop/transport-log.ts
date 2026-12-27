import type { TransportLogEntry } from './transport-provider.ts'

/** Ring-buffer log cap per instance（滚动日志上限，截断 200 行）. */
export const RING_BUFFER_LIMIT = 200

/** Display/persistence cap after provider redaction: bounds incremental parsing and the
 *  32×200 ring footprint without weakening the classifier's complete-line view. */
export const RING_LOG_MESSAGE_MAX_CHARS = 4 * 1024
const RING_LOG_TRUNCATION_SUFFIX = ' … [truncated]'

/** Grow lazily, then overwrite the oldest entry in constant time. Readers
 * own their snapshots, so a wrapped write never mutates a published entry. */
export class TransportLog {
  readonly #entries: TransportLogEntry[] = []
  readonly #limit: number
  #next = 0

  constructor(limit = RING_BUFFER_LIMIT) {
    this.#limit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : RING_BUFFER_LIMIT
  }

  append(level: TransportLogEntry['level'], message: string): void {
    if (this.#limit === 0) return
    const retainedMessage =
      message.length <= RING_LOG_MESSAGE_MAX_CHARS
        ? message
        : `${message.slice(0, RING_LOG_MESSAGE_MAX_CHARS - RING_LOG_TRUNCATION_SUFFIX.length)}${RING_LOG_TRUNCATION_SUFFIX}`

    this.#entries[this.#next] = { ts: Date.now(), level, message: retainedMessage }
    this.#next = (this.#next + 1) % this.#limit
  }
  snapshot(): TransportLogEntry[] {
    const entries = this.#entries
    return entries.map((_, i) => ({ ...entries[(this.#next + i) % entries.length]! }))
  }
  clear(): void {
    this.#entries.length = 0
    this.#next = 0
  }
}
