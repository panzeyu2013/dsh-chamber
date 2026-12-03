/**
 * Pending title click for double-click rename across a shell switch. Native
 * double-click handles pairs within one shell. A first click on a foreign
 * session title opens the session immediately and records the pair here.
 * MUST be global across N-ctx shells (a cross-source double click lands click2
 * in a different SidebarRoot tree) and keyed by (sourceId, sessionId) — NOT a
 * DOM node — since cloned instances can carry the same session UUID.
 * INVARIANT: a control that STOPS the click's propagation MUST call
 * clearPendingClick itself (React's stopPropagation also stops the native
 * event), or a surviving pending would spuriously rename a later click.
 */
import { assertSingletonModule } from './singleton.ts'

assertSingletonModule('pending-click')

/**
 * Time to match a second title click after a shell switch. The short fallback
 * stays inside the 450ms blank-row ghost grace in the shell that armed it.
 */
export const DOUBLE_CLICK_WINDOW_MS = 350

interface PendingClick {
  /** The row's OWNING source (not the tree that recorded it) — a cross-source double click switches shells between clicks. */
  sourceId: string
  sessionId: string
  /** Click time on the MONOTONIC clock (performance.now()); the window is a gap between clicks, not an absolute deadline. */
  at: number
}

/** One shared pending slot — a fresh click always supersedes the older one. */
let pending: PendingClick | null = null

/**
 * Note a session-row click and answer whether it is the SECOND click of a
 * deliberate double click on the SAME (sourceId, sessionId): false = record and
 * open immediately (zero delay); true = consume and request rename. The
 * window is one-sided: a slow/misjudged second click re-opens, never renames.
 */
export function noteSessionRowClick(sourceId: string, sessionId: string, now = performance.now()): boolean {
  if (consumePendingSessionRowClick(sourceId, sessionId, now)) return true
  pending = { sourceId, sessionId, at: now }
  return false
}

/** Complete a click pair begun on a title in a different shell without arming a new pair. */
export function consumePendingSessionRowClick(sourceId: string, sessionId: string, now = performance.now()): boolean {
  if (pending !== null && pending.sourceId === sourceId && pending.sessionId === sessionId && now - pending.at <= DOUBLE_CLICK_WINDOW_MS) {
    pending = null
    return true
  }
  return false
}

/** Drop the pending (inner row buttons, outside clicks). */
export function clearPendingClick(): void {
  pending = null
}

/**
 * Whether the event target lies inside the pending session row, matched by the
 * `data-session-id` / `data-chamber-section` attributes via closest() so it works
 * across shells and never holds a stale row reference. Another source's row is
 * "outside" (source-scoped pending).
 */
export function isClickInsidePendingRow(target: unknown): boolean {
  if (pending === null) return false
  if (typeof target !== 'object' || target === null) return false
  const node = target as {
    closest?: (selector: string) => Element | null
    parentElement?: { closest?: (selector: string) => Element | null } | null
  }
  const walker = typeof node.closest === 'function' ? node : (node.parentElement ?? null)
  if (walker === null || typeof walker.closest !== 'function') return false
  const section = walker.closest('[data-chamber-section]')
  if (section === null || section.getAttribute('data-chamber-section') !== pending.sourceId) return false
  const row = walker.closest('[data-session-id]')
  return row !== null && row.getAttribute('data-session-id') === pending.sessionId
}

/** Test-only reset of the shared pending. */
export function __resetPendingClickForTests(): void {
  pending = null
}
