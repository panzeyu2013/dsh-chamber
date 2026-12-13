/**
 * Row hover-card intent: the dwell/grace state machine behind `RowHoverCard`.
 *
 * Leave cancels the dwell and consults this store's live open bit when arming
 * the grace. It can close an open whose React commit is still pending.
 * Consumers use `useSyncExternalStore` so a superseded open cannot paint.
 *
 * ONE VISIBLE CARD PER DOCUMENT (the slot below): a second card opening dismisses
 * the first. Window blur, page hide and source hide cancel pending dwells and
 * dismiss the visible card. These cards live outside their source's DOM.
 */
import { assertSingletonModule } from './singleton.ts'

assertSingletonModule('hover-intent')

/**
 * The one visible row card in this document, as its own dismiss callback.
 * Module-global for the same reason `shared/pending-click.ts` is: every N-ctx shell
 * mounts its own sidebar tree, and only one card may be visible on the page.
 */
let visibleCard: (() => void) | null = null
// Includes pointers waiting for the owner to re-enable a row. A page or
// source dismissal must forget those entries even while no timer is running.
const pendingCards = new Set<() => void>()

/** Cancel row hover on a page or source visibility loss, including dwells. */
export function dismissVisibleRowCard(): void {
  for (const dismiss of pendingCards) dismiss()
  visibleCard?.()
}

/**
 * One lazy dismissal watch for the page. Bind on the first dwell so blur
 * before the first open can cancel it too.
 */
let watchBound = false
function bindDismissWatch(): void {
  if (watchBound) return
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  watchBound = true
  window.addEventListener('blur', dismissVisibleRowCard)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') dismissVisibleRowCard()
  })
}

/** Hover dwell before a row card opens (the official HoverCard's default). */
export const HOVER_OPEN_DELAY_MS = 500

/** Grace after the pointer leaves, so it can cross the 8px gap onto the card. */
export const HOVER_CLOSE_GRACE_MS = 200

/** Construction options: timing and the initial owner gate. */
export interface HoverIntentOptions {
  /** Dwell before opening (default {@link HOVER_OPEN_DELAY_MS}). */
  openDelayMs?: number
  /** Grace before closing after a leave (default {@link HOVER_CLOSE_GRACE_MS}). */
  graceMs?: number
  /** Suppress opening and close an open card; mirror the owner's `disabled`. */
  disabled?: boolean
  /** Recheck the live anchor at dwell expiry, even if no leave was delivered. */
  canOpen?: () => boolean
}

/**
 * Pointer-driven hover lifecycle for one card: the observable store the component
 * renders from.
 */
export interface HoverIntent {
  /** The pointer entered the anchor+card region. */
  enter(): void
  /** The pointer left the anchor+card region. */
  leave(): void
  /** A press outside the card: dismiss now, stay closed until the next enter. */
  press(): void
  /** Closing the owner gate suspends hover. Reopening starts a full dwell if still inside. */
  setDisabled(disabled: boolean): void
  /** Cancel hover and reset the snapshot. The owner may later resume. */
  dispose(): void
  /** Whether the card is visible right now — the render authority. */
  isOpen(): boolean
  /** Subscribe to visibility changes. @returns the unsubscribe function. */
  subscribe(listener: () => void): () => void
}

/**
 * Build the intent machine for one card. @returns the {@link HoverIntent} handle.
 */
export function createHoverIntent(options: HoverIntentOptions = {}): HoverIntent {
  const openDelayMs = options.openDelayMs ?? HOVER_OPEN_DELAY_MS
  const graceMs = options.graceMs ?? HOVER_CLOSE_GRACE_MS
  const canOpen = options.canOpen
  const listeners = new Set<() => void>()
  let open = false
  let disabled = options.disabled ?? false
  let dwell: ReturnType<typeof setTimeout> | null = null
  let grace: ReturnType<typeof setTimeout> | null = null

  const clearDwell = (): void => {
    if (dwell !== null) clearTimeout(dwell)
    dwell = null
    pendingCards.delete(dismiss)
  }
  const clearGrace = (): void => {
    if (grace === null) return
    clearTimeout(grace)
    grace = null
  }
  const dismiss = (): void => {
    clearDwell()
    clearGrace()
    setOpen(false)
  }
  /** Take the page slot, dismissing whichever card held it (see the header). */
  const claimSlot = (): void => {
    const previous = visibleCard
    // Claim BEFORE dismissing: the previous card's release must not clear the slot we just took.
    visibleCard = dismiss
    if (previous !== null && previous !== dismiss) previous()
  }
  const releaseSlot = (): void => {
    if (visibleCard === dismiss) visibleCard = null
  }
  /** The only writer of visibility: it publishes exactly the transitions. */
  const setOpen = (next: boolean): void => {
    if (open === next) return
    open = next
    if (next) {
      claimSlot()
    } else {
      releaseSlot()
    }
    for (const listener of listeners) listener()
  }

  const enter = (): void => {
    clearGrace()
    if (open || dwell !== null) return
    bindDismissWatch()
    pendingCards.add(dismiss)
    if (disabled) return
    dwell = setTimeout(() => {
      dwell = null
      pendingCards.delete(dismiss)
      if (canOpen?.() !== false) setOpen(true)
    }, openDelayMs)
  }

  return {
    enter,
    leave(): void {
      clearDwell()
      if (!open || grace !== null) return
      grace = setTimeout(() => {
        grace = null
        setOpen(false)
      }, graceMs)
    },
    press: dismiss,
    setDisabled(next: boolean): void {
      if (disabled === next) return
      disabled = next
      if (disabled) {
        // Grace means the pointer already left. Only a live hover can resume.
        const inside = dwell !== null || (open && grace === null)
        clearDwell()
        clearGrace()
        if (inside) pendingCards.add(dismiss)
        setOpen(false)
      } else if (pendingCards.has(dismiss)) enter()
    },
    dispose: dismiss,
    isOpen: () => open,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
