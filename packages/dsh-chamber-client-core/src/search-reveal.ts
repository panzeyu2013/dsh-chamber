/**
 * P1-3 page-level search reveal: the target a search result click wants the
 * sidebar to expose. It is deliberately separate from search-state:
 * clearSearch() deletes a source's SourceSearchState (the click clears the
 * capsule), while the reveal must survive until the target row acknowledges.
 *
 * N-ctx: every sidebar shell sees the same reveal; only the painted shell that
 * owns the source consumes it. The map is keyed by source id, with the source
 * fingerprint captured at click time so a reconnected generation cannot inherit
 * a stale scroll.
 */
import { assertSingletonModule } from './singleton.ts'
import { chamberBridge } from './aggregate-store.ts'

assertSingletonModule('search-reveal')

/** Page-level bound even when no owning shell is mounted to run the hook timer. */
export const SEARCH_REVEAL_MAX_AGE_MS = 120_000

export interface SearchReveal {
  readonly sessionId: string
  /** True only for keyboard/AT activation; pointer clicks must not steal focus. */
  readonly focus: boolean
  readonly sourceFingerprint: string
}

const reveals = new Map<string, SearchReveal>()
const listeners = new Set<() => void>()
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearExpiry(sourceId: string): void {
  const timer = expiryTimers.get(sourceId)
  if (timer === undefined) return
  clearTimeout(timer)
  expiryTimers.delete(sourceId)
}

function drop(sourceId: string): void {
  reveals.delete(sourceId)
  clearExpiry(sourceId)
}

function scheduleExpiry(sourceId: string, reveal: SearchReveal): void {
  clearExpiry(sourceId)
  const timer = setTimeout(() => {
    expiryTimers.delete(sourceId)
    if (reveals.get(sourceId) !== reveal) return
    reveals.delete(sourceId)
    notify()
  }, SEARCH_REVEAL_MAX_AGE_MS)
  // Node's test/runtime timer must not hold the process open; browsers return a number.
  const unrefable = timer as unknown as { unref?: () => void }
  unrefable.unref?.()
  expiryTimers.set(sourceId, timer)
}

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch (error) {
      console.error('[chamber] search-reveal listener threw:', error)
    }
  }
}

export function subscribeSearchReveal(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getSearchReveal(sourceId: string): SearchReveal | undefined {
  return reveals.get(sourceId)
}

export function requestSearchReveal(sourceId: string, sessionId: string, focus = false): void {
  const source = chamberBridge.getServers().find(server => server.id === sourceId && server.connected)
  const reveal: SearchReveal = {
    sessionId,
    focus,
    // Empty sentinel: a reveal requested while the source is absent must NOT survive the
    // next connected generation. A real fingerprint is captured when available.
    sourceFingerprint: source?.sourceFingerprint ?? '',
  }
  reveals.set(sourceId, reveal)
  scheduleExpiry(sourceId, reveal)
  notify()
}

/** Consume one reveal; a stale/different target is a no-op. */
export function acknowledgeSearchReveal(sourceId: string, sessionId: string): void {
  const current = reveals.get(sourceId)
  if (current === undefined || current.sessionId !== sessionId) return
  drop(sourceId)
  notify()
}

/** Failure/other navigation cancels a pending reveal. */
export function clearSearchReveal(sourceId: string, sessionId?: string): void {
  const current = reveals.get(sourceId)
  if (current === undefined) return
  if (sessionId !== undefined && current.sessionId !== sessionId) return
  drop(sourceId)
  notify()
}

/** A different explicit open/activation cancels stale pending reveals. */
function retainOnly(match: (sourceId: string, reveal: SearchReveal) => boolean): void {
  let changed = false
  for (const [sourceId, reveal] of [...reveals]) {
    if (match(sourceId, reveal)) continue
    drop(sourceId)
    changed = true
  }
  if (changed) notify()
}

chamberBridge.onOpenSession(({ sourceId, sessionId }) => {
  retainOnly((id, reveal) => id === sourceId && reveal.sessionId === sessionId)
})

chamberBridge.onActivateSource(sourceId => {
  retainOnly(id => id === sourceId)
})

// Only a connected source whose fingerprint changed is a hard invalidation. An
// id absent from the current roster is NOT proof of removal (slow boot / fallback
// roster); keep it for the target shell and let its max age close the loop.
chamberBridge.subscribe(() => {
  if (reveals.size === 0) return
  const servers = chamberBridge.getServers()
  let changed = false
  for (const [sourceId, reveal] of [...reveals]) {
    const live = servers.find(server => server.id === sourceId)
    if (live === undefined) continue
    if (live.connected !== true || live.sourceFingerprint !== reveal.sourceFingerprint) {
      drop(sourceId)
      changed = true
    }
  }
  if (changed) notify()
})
