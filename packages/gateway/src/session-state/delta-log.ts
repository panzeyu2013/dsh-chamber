/** A cursor is committed before delivery. After a restart only the cursor survives. */
import type { SessionStateDelta } from '@dsh-chamber/control-plane'
import { isWatermark } from '@dsh-chamber/dsh-chamber-wire/json-guards'

export const SSE_RING_MAX = 1_024
type Listener = (delta: SessionStateDelta) => void

export function createDeltaLog(initialCursor: number, warn: (message: string) => void) {
  const ring: SessionStateDelta[] = []
  const listeners = new Set<Listener>()
  let cursor = initialCursor

  // Capture the subscribers at commit. A write inside a listener must not
  // overtake delivery to later listeners or replay to a new subscriber.
  type Delivery = { delta: SessionStateDelta; targets: Listener[]; next?: Delivery }
  let tail: Delivery | undefined
  function append(change: Omit<SessionStateDelta, 'cursor'>) {
    const delta = { ...change, cursor: ++cursor }
    ring[(cursor - initialCursor - 1) % SSE_RING_MAX] = delta
    if (!listeners.size) return
    let current: Delivery | undefined = { delta, targets: [...listeners] }
    if (tail) {
      tail.next = current
      tail = current
      return
    }
    tail = current
    try {
      // Release completed batches as we go, even for chained synchronous writes.
      while (current) {
        for (const notify of current.targets) {
          try {
            notify(current.delta)
          } catch (error) {
            warn('delta listener failed: ' + (error instanceof Error ? error.message : String(error)))
          }
        }
        current = current.next
      }
    } finally {
      tail = undefined
    }
  }

  function replayFrom(since: number): SessionStateDelta[] | null {
    if (!isWatermark(since) || since > cursor || since < cursor - ring.length) return null
    const result: SessionStateDelta[] = []
    for (let offset = since - initialCursor; offset < cursor - initialCursor; offset++) {
      result.push(ring[offset % SSE_RING_MAX]!)
    }
    return result
  }

  return {
    get cursor() {
      return cursor
    },
    append,
    replayFrom,
    subscribe(listener: Listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
