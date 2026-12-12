/**
 * Deferred-chunk row settlement: a bounded wait per chunk.
 *
 * The deferred cluster loads PER ROW after the boot settles; a chunk that never
 * arrives (proxy stall, dropped response, hung fetch) used to hang the `Promise.all`
 * forever, so the whole cluster stayed unmounted and the shell got NO diagnostic
 * (the per-row catch only witnesses rejections). This leaf gives every row a
 * deadline: a row whose chunk never settles is reported as a failed id like a rejection,
 * and the shell re-boots the instance to retry (design 09 §3.5 — deferred failures
 * are diagnostics, never a boot gate).
 *
 * The shell schedules the cluster and the composite owns the roster and report.
 */

import { afterNextPaint } from './frame-coalescer.ts'

/** A slow or degraded layout must still be able to load its optional plugins. */
const DEFERRED_LAYOUT_WAIT_MS = 250

export type ScheduleDeferredRows = (load: (isCurrent: () => boolean) => void) => () => void

/** Each shell may schedule its optional rows only after a successful boot. */
export function createDeferredRowsScheduler(
  container: HTMLElement,
  isCurrent: () => boolean,
): {
  schedule: ScheduleDeferredRows
  settle(): void
} {
  let settled = false
  let pending: (() => void) | undefined
  return {
    schedule(load) {
      let cancelPaint: (() => void) | undefined
      const start = (): void => {
        if (!isCurrent()) return
        cancelPaint = afterLayoutPaint(container, () => {
          if (isCurrent()) load(isCurrent)
        })
      }
      if (settled) start()
      else pending = start
      return () => {
        if (pending === start) pending = undefined
        cancelPaint?.()
      }
    },
    settle() {
      settled = true
      const start = pending
      pending = undefined
      start?.()
    },
  }
}

/** Give the mounted application a frame before fetching the optional chunks. */
function afterLayoutPaint(container: HTMLElement, run: () => void): () => void {
  let cancelPaint: (() => void) | undefined
  const hasLayout = (): boolean => container.querySelector(':scope > :not([data-dsh-boot])') !== null
  if (hasLayout()) return afterNextPaint(run)
  const observer = new MutationObserver(() => {
    if (hasLayout()) afterLayout()
  })
  const fallback = setTimeout(afterLayout, DEFERRED_LAYOUT_WAIT_MS)
  function afterLayout(): void {
    observer.disconnect()
    clearTimeout(fallback)
    cancelPaint = afterNextPaint(run)
  }
  observer.observe(container, { childList: true })
  return () => {
    clearTimeout(fallback)
    observer.disconnect()
    cancelPaint?.()
  }
}

/** How long one deferred chunk may take before its row is reported as failed (ms).
 *  Generous on purpose: the wave is same-origin but a slow SSH/WAN link legitimately needs
 *  seconds per chunk, and a FALSE timeout costs the auto re-boot path (one banner + a fresh
 *  boot). 30 s still turns a true hang into a reportable failure well inside a page session. */
export const DEFERRED_ROW_DEADLINE_MS = 30_000

/** The row's deadline expired before its chunk settled (the chunk was never witnessed). */
export class DeferredRowTimeoutError extends Error {
  readonly id: string
  readonly deadlineMs: number

  constructor(id: string, deadlineMs: number) {
    super(`deferred chunk ${id} did not settle within ${deadlineMs}ms`)
    this.name = 'DeferredRowTimeoutError'
    this.id = id
    this.deadlineMs = deadlineMs
  }
}

/**
 * Resolve `load` on arrival, or reject with {@link DeferredRowTimeoutError} at the
 * deadline. Retirement stops the timer and releases the awaiting boot. The
 * import itself can still finish, and its result is ignored.
 */
export function withDeferredRowDeadline<T>(
  id: string,
  load: Promise<T>,
  deadlineMs: number = DEFERRED_ROW_DEADLINE_MS,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    const abort = (): void => {
      cleanup()
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new DeferredRowTimeoutError(id, deadlineMs))
    }, deadlineMs)
    load.then(
      value => {
        cleanup()
        resolve(value)
      },
      error => {
        cleanup()
        reject(error)
      },
    )
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })
}
