/**
 * Sidebar scroll anchor sync (N-ctx): a plain view switch swaps in the incoming
 * shell's stale `scrollTop`, so the whole sidebar resets to the top, then jumps
 * on server switch. Fix without touching the bridge: rows/containers are tagged
 * in the DOM (identical projection ⇒ identical row ids), the outgoing shell's
 * topmost visible row + offset + raw scrollTop are captured, then applied to the
 * incoming shell.
 *
 * Restore copies scrollTop when the target mounts, then refines once when the
 * anchor can be measured. Input and newer selections cancel that refinement.
 * Ghost rows are never anchors.
 *
 * Dependency-free, DOM-only, no React import.
 */

export interface SidebarScrollAnchor {
  /** `data-chamber-row` of the topmost visible row; null = fallback to scrollTop. */
  id: string | null
  /** The row's offset from the container's visible top (px). */
  offset: number
  /** Raw scrollTop captured alongside the anchor (fallback). */
  scrollTop: number
}

const INSTANCE_VIEW_SELECTOR = '.instance-view'
const SCROLL_CONTAINER_SELECTOR = '[data-chamber-sidebar-scroll]'
const ROW_SELECTOR = '[data-chamber-row]'
/** Attribute name behind {@link ROW_SELECTOR} (single-lookup row resolution). */
const ROW_ATTRIBUTE = 'data-chamber-row'
/** Timer fallback cadence when rAF is unavailable or the document is hidden. */
const RETRY_MS = 80
/**
 * Frame-tight (rAF) retry budget for a restore chain: parking within a frame of
 * the container mounting matters, but a per-frame DOM walk through the whole boot
 * window runs while the chamber mounts every shell. After this budget the chain
 * drops to the {@link RETRY_MS} timer cadence (12x fewer attempts/s), which
 * measures the same settled content the REFINE phase wants.
 */
const FRAME_TIGHT_BUDGET_MS = 200

/** A view switch skips the outgoing anchor when the incoming shell owns a pending
 *  search reveal; the reveal's own scrollIntoView is authoritative. */
export function shouldSkipSidebarScrollRestore(instanceId: string, paintedId: string, hasReveal: boolean): boolean {
  return instanceId === paintedId || hasReveal
}

function findInstanceView(instanceId: string): HTMLElement | null {
  // Iterate instead of building a selector from the id — registry ids are not
  // guaranteed selector-safe, and the view count is small.
  for (const view of document.querySelectorAll<HTMLElement>(INSTANCE_VIEW_SELECTOR)) {
    if (view.dataset.instance === instanceId) return view
  }
  return null
}

function findScrollContainer(instanceId: string): HTMLElement | null {
  const view = findInstanceView(instanceId)
  if (view === null) return null
  return view.querySelector<HTMLElement>(SCROLL_CONTAINER_SELECTOR)
}

function findRow(container: HTMLElement, id: string): HTMLElement | null {
  // Row ids contain non-selector-safe chars, so the attribute value is escaped.
  // One lookup avoids a per-frame scan during the boot window; the plain scan
  // stays as the fallback (identical semantics: first match, dataset compare).
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return container.querySelector<HTMLElement>(`[${ROW_ATTRIBUTE}="${CSS.escape(id)}"]`)
  }
  for (const row of container.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
    if (row.dataset.chamberRow === id) return row
  }
  return null
}

/**
 * Capture the outgoing (currently displayed) shell's sidebar scroll anchor; null
 * when its container is not mounted (nothing to sync — the caller skips restore).
 */
export function captureSidebarScrollAnchor(instanceId: string): SidebarScrollAnchor | null {
  const container = findScrollContainer(instanceId)
  if (container === null) return null
  const scrollTop = Math.max(0, container.scrollTop)
  if (scrollTop === 0) return { id: null, offset: 0, scrollTop }
  const containerRect = container.getBoundingClientRect()
  // Row rects are viewport-relative and already account for scrollTop: the visible
  // top is the container's top edge (adding scrollTop would pick a row ~scrollTop
  // px BELOW the true topmost one and make restore land at ~2·scrollTop).
  const visibleTop = containerRect.top
  // Browsing deep in a long list usually leaves a row across the top edge.
  // Hit-test that row directly before reading the geometry of earlier rows.
  if (typeof document.elementFromPoint === 'function') {
    const x = containerRect.left + containerRect.width * 0.7
    const y = Math.max(0, visibleTop) + 1
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>(ROW_SELECTOR)
    if (row != null && container.contains(row) && row.dataset.chamberGhost === undefined) {
      const rect = row.getBoundingClientRect()
      if (rect.top <= visibleTop && rect.bottom > visibleTop) {
        return { id: row.dataset.chamberRow ?? null, offset: rect.top - visibleTop, scrollTop }
      }
    }
  }
  // First row (document order) whose bottom reaches the visible top.
  for (const row of container.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
    // Skip GHOST rows (data-chamber-ghost — the departed blank "New Session" slot
    // kept as a visibility:hidden placeholder during the 450ms grace): they carry
    // full geometry but only the ARMING shell renders them, so anchoring on one
    // would make restoreSidebarScroll retry to the deadline with a stale scroll.
    if (row.dataset.chamberGhost !== undefined) continue
    const rect = row.getBoundingClientRect()
    if (rect.bottom >= visibleTop) {
      // offset = the row's viewport top relative to the container's viewport top.
      return { id: row.dataset.chamberRow ?? null, offset: rect.top - containerRect.top, scrollTop }
    }
  }
  return { id: null, offset: 0, scrollTop }
}

/** Only the latest cross-source selection may still refine its scroll anchor. */
let cancelRestore: (() => void) | undefined

/**
 * Restore the captured anchor on the INCOMING shell's sidebar container.
 * PARK copies the raw `anchor.scrollTop` before any visibility gate (no rects
 * needed — safe while hidden, and the reveal cannot flicker); REFINE, gated on
 * checkVisibility, puts the anchored row at the same screen offset once rects
 * are trustworthy. A missing row keeps the parked position during the bounded
 * lookup. After user input, the scroll position belongs to the user.
 */
export function restoreSidebarScroll(instanceId: string, anchor: SidebarScrollAnchor | null, timeoutMs = 8000): void {
  cancelRestore?.()
  if (anchor === null) return
  const startedAt = Date.now()
  let cancelRetry: (() => void) | undefined
  let input: AbortController | undefined
  let parkedContainer: HTMLElement | null = null
  let parkedTop = 0
  let wasVisible = false

  const finish = (): void => {
    cancelRetry?.()
    input?.abort()
    if (cancelRestore === finish) cancelRestore = undefined
  }
  const retry = (containerMissing: boolean): void => {
    const elapsed = Date.now() - startedAt
    if (elapsed >= timeoutMs) {
      finish()
      return
    }
    if (containerMissing && elapsed < FRAME_TIGHT_BUDGET_MS
      && typeof requestAnimationFrame === 'function' && document.visibilityState !== 'hidden') {
      const frame = requestAnimationFrame(attempt)
      cancelRetry = () => cancelAnimationFrame(frame)
      return
    }
    const timer = window.setTimeout(attempt, RETRY_MS)
    cancelRetry = () => window.clearTimeout(timer)
  }
  const attempt = (): void => {
    if (cancelRestore !== finish) return
    cancelRetry = undefined
    const container = findScrollContainer(instanceId)
    if (container === null) {
      retry(true)
      return
    }
    if (anchor.scrollTop === 0 && anchor.id === null) {
      if (container.scrollTop !== 0) container.scrollTop = 0
      finish()
      return
    }
    const containerChanged = container !== parkedContainer
    if (containerChanged) {
      input?.abort()
      input = new AbortController()
      parkedContainer = container
      wasVisible = false
      if (container.scrollTop !== anchor.scrollTop) container.scrollTop = anchor.scrollTop
      parkedTop = container.scrollTop
      const options = { passive: true, signal: input.signal }
      for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
        container.addEventListener(event, finish, options)
      }
      // Momentum and scrollbar changes can arrive without a new pointer event.
      container.addEventListener('scroll', () => {
        if (wasVisible && Math.abs(container.scrollTop - parkedTop) > 1) finish()
      }, options)
    }
    if (container.checkVisibility?.({ visibilityProperty: true }) === false) {
      retry(false)
      return
    }
    // Hidden layout can clamp the first park. Give the visible layout one chance
    // to accept it. Never re-park while waiting for an absent anchor row.
    if (!containerChanged && !wasVisible && Math.abs(parkedTop - anchor.scrollTop) > 1) {
      container.scrollTop = anchor.scrollTop
      parkedTop = container.scrollTop
    }
    wasVisible = true
    if (anchor.id === null) {
      finish()
      return
    }
    const row = findRow(container, anchor.id)
    if (row === null || row.dataset.chamberGhost !== undefined) {
      retry(false)
      return
    }
    const current = container.scrollTop
    const target = row.getBoundingClientRect().top - container.getBoundingClientRect().top + current - anchor.offset
    if (Math.abs(target - current) > 1) {
      container.scrollTop = Math.max(0, Math.min(target, container.scrollHeight - container.clientHeight))
    }
    finish()
  }
  cancelRestore = finish
  attempt()
}
