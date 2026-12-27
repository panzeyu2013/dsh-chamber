import type { IncomingMessage } from 'node:http'
import type { ProxyResponse } from './proxy-forward-contract.ts'

/** Only time spent waiting for a readable upstream is link evidence. A
 * backpressured client still has a bound, and drain starts a fresh idle window. */
export function createResponseFlow(
  upstream: IncomingMessage,
  downstream: ProxyResponse,
  idleMs: number,
  drainMs: number,
  onIdle: () => void,
  onBlocked: () => void,
) {
  let timer: NodeJS.Timeout | undefined
  let paused = false
  let stopped = false

  function arm(ms: number, expire: () => void) {
    clearTimeout(timer)
    timer = ms > 0 ? setTimeout(expire, ms) : undefined
    timer?.unref?.()
  }
  function resume() {
    if (stopped || !paused) return
    paused = false
    arm(idleMs, onIdle)
    upstream.resume()
  }
  arm(idleMs, onIdle)
  return {
    progress() {
      if (!stopped && !paused) timer?.refresh()
    },
    write(chunk: Buffer) {
      if (stopped) return
      const accepted = downstream.write(chunk)
      if (accepted || paused || stopped) return
      paused = true
      arm(drainMs, onBlocked)
      downstream.once('drain', resume)
      upstream.pause()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      if (paused) downstream.removeListener('drain', resume)
    },
  }
}
