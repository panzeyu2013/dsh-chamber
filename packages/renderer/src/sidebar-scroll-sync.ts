/**
 * Sidebar scroll anchor sync (N-ctx): a plain view switch swaps in the incoming
 * shell's stale `scrollTop`, so the whole sidebar resets to the top, then jumps
 * on server switch. Fix without touching the bridge: rows/containers are tagged
 * in the DOM (identical projection ⇒ identical row ids), the outgoing shell's
 * topmost visible row + offset + raw scrollTop are captured, then applied to the
 * incoming shell.
 *
 * A painted sidebar records its anchor as it scrolls and lays out. Restore
 * transfers that snapshot during the target's layout and refines once the row
 * can be measured. Input and newer selections cancel a pending restore.
 * Ghost rows are never anchors.
 *
 */

import { afterNextPaint } from './frame-coalescer.ts'
import { shouldRunBackgroundPhase } from './background-phase.ts'
import { subscribeShellVisibility } from './shell-visibility.ts'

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
const ROW_ATTRIBUTE = 'data-chamber-row'
// FLIP exit clones keep the row id but are inert, outside the live list order.
const LIVE_ROW = ':not([inert])'
const ROW_SELECTOR = `[${ROW_ATTRIBUTE}]${LIVE_ROW}`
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
    return container.querySelector<HTMLElement>(`[${ROW_ATTRIBUTE}="${CSS.escape(id)}"]${LIVE_ROW}`)
  }
  for (const row of container.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
    if (row.dataset.chamberRow === id) return row
  }
  return null
}

/** Lower bound by row bottom; keep the exact edge where bottom equals visibleTop. */
function firstRowAtEdge(rows: ArrayLike<HTMLElement>, visibleTop: number): number {
  let start = 0
  let end = rows.length
  while (start < end) {
    const middle = start + Math.floor((end - start) / 2)
    if (rows[middle]!.getBoundingClientRect().bottom < visibleTop) start = middle + 1
    else end = middle
  }
  return start
}

type MeasuredRow = Pick<SidebarScrollAnchor, 'id' | 'offset'>

function measureRowAtEdge(row: HTMLElement, visibleTop: number): MeasuredRow | undefined {
  // Ghosts have full geometry but only the arming shell renders them.
  if (row.dataset.chamberGhost !== undefined) return undefined
  const rect = row.getBoundingClientRect()
  if (rect.bottom >= visibleTop) return { id: row.dataset.chamberRow ?? null, offset: rect.top - visibleTop }
}

/** A gap/header miss finds the first live row touching or below the edge in DOM order. */
function firstAnchorAtEdge(container: HTMLElement, visibleTop: number): MeasuredRow | undefined {
  const rows = container.querySelectorAll<HTMLElement>(ROW_SELECTOR)
  if (rows.length === 0) return undefined
  const animations = container.getAnimations?.({ subtree: true })
  const moving = new Set<Element>()
  for (const { effect } of animations ?? []) {
    const target = (effect as KeyframeEffect | null)?.target
    if (target?.matches(ROW_SELECTOR) === true) moving.add(target)
  }
  let ordered: ArrayLike<HTMLElement> = rows
  let movingAnchor: MeasuredRow | undefined
  if (moving.size > 0) {
    // FLIP transforms can cross row bottoms. Measure those few rows outright
    // and binary-search live stationary rows preceding the first moving hit.
    const stationary: HTMLElement[] = []
    for (const row of rows) {
      if (!moving.has(row)) stationary.push(row)
      else {
        movingAnchor = measureRowAtEdge(row, visibleTop)
        if (movingAnchor !== undefined) break
      }
    }
    ordered = stationary
  }
  const first = animations === undefined ? 0 : firstRowAtEdge(ordered, visibleTop)
  for (let index = first; index < ordered.length; index += 1) {
    const measured = measureRowAtEdge(ordered[index]!, visibleTop)
    if (measured !== undefined) return measured
  }
  return movingAnchor
}

function measureSidebarScrollAnchor(container: HTMLElement): SidebarScrollAnchor {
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
  const measured = firstAnchorAtEdge(container, visibleTop) ?? { id: null, offset: 0 }
  return { ...measured, scrollTop }
}

const TOP_ANCHOR: SidebarScrollAnchor = { id: null, offset: 0, scrollTop: 0 }
const anchors = new WeakMap<HTMLElement, SidebarScrollAnchor>()

/** Read the painted sidebar's last observation without asking for layout. */
export function getSidebarScrollAnchor(instanceId: string): SidebarScrollAnchor | null {
  const container = findScrollContainer(instanceId)
  return container === null ? null : anchors.get(container) ?? null
}

/** Observe only the painted sidebar, and inspect its rows only when scrolled. */
export function observeSidebarScrollAnchor(instanceId: string): () => void {
  let container: HTMLElement | null = null
  let cancelSample: (() => void) | undefined
  let sampleRequested = false
  let watchingRows = false
  const visible = (): boolean => shouldRunBackgroundPhase(document.visibilityState)
  const stopSample = (): void => {
    cancelSample?.()
    cancelSample = undefined
    sampleRequested = false
  }
  const updateMutationTargets = (rebound = false): void => {
    if (mutation === undefined) return
    const nextWatch = container !== null && (anchors.get(container)?.scrollTop ?? 0) > 0 && visible()
    if (nextWatch === watchingRows && !rebound) return
    watchingRows = nextWatch
    mutation.disconnect()
    if (container === null) return
    // Observe only direct children on the path to the view so list removal
    // releases the old scrollport even when it never receives another scroll.
    for (let parent = container.parentElement; parent !== null; parent = parent.parentElement) {
      mutation.observe(parent, { childList: true })
      if (parent.matches(INSTANCE_VIEW_SELECTOR)) break
    }
    if (watchingRows) mutation.observe(container, { childList: true, subtree: true })
  }
  const sample = (): void => {
    stopSample()
    if (!container?.isConnected || !visible()) return
    anchors.set(container, measureSidebarScrollAnchor(container))
    updateMutationTargets()
  }
  const schedule = (): void => {
    if (container === null || !visible() || sampleRequested) return
    sampleRequested = true
    if (resize === undefined) cancelSample = afterNextPaint(sample)
    else {
      // A new size observation also arrives when a warm sidebar retains the same box.
      // Measure in that layout delivery, before another task can mutate the transcript.
      resize.unobserve(container)
      resize.observe(container)
    }
  }
  const refresh = (): void => {
    if (container === null || !visible()) return
    const anchor = anchors.get(container)
    // A layout change can retire the sampled row before the next paint.
    if (anchor?.id != null) anchors.set(container, { id: null, offset: 0, scrollTop: anchor.scrollTop })
    schedule()
  }
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
    if (entries.some(entry => entry.target === container)) sample()
  }) : undefined
  const mutation = typeof MutationObserver === 'function' ? new MutationObserver(() => {
    if (container?.isConnected === false) bind(findScrollContainer(instanceId))
    else if (watchingRows) refresh()
  }) : undefined
  const bind = (next: HTMLElement | null): void => {
    if (next === container) return
    stopSample()
    resize?.disconnect()
    container = next
    updateMutationTargets(true)
    schedule()
  }
  const onScroll = (event: Event): void => {
    const target = event.target
    if (!visible() || !(target instanceof HTMLElement) || !target.matches(SCROLL_CONTAINER_SELECTOR)
      || target.closest<HTMLElement>(INSTANCE_VIEW_SELECTOR)?.dataset.instance !== instanceId) return
    bind(target)
    // Keep the raw offset current while the row snapshot waits for paint.
    const scrollTop = Math.max(0, target.scrollTop)
    if (anchors.get(target)?.scrollTop === scrollTop) return
    anchors.set(target, { id: null, offset: 0, scrollTop })
    updateMutationTargets()
    if (scrollTop > 0) schedule()
  }
  const onVisibility = (): void => {
    updateMutationTargets()
    if (visible()) schedule()
    else {
      stopSample()
      resize?.disconnect()
    }
  }
  bind(findScrollContainer(instanceId))
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  document.addEventListener('visibilitychange', onVisibility)
  const unsubscribe = subscribeShellVisibility(onVisibility)
  return () => {
    bind(null)
    document.removeEventListener('scroll', onScroll, true)
    document.removeEventListener('visibilitychange', onVisibility)
    unsubscribe()
  }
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
  let listeningContainer: HTMLElement | null = null
  let parkedContainer: HTMLElement | null = null
  let parkedTop = 0
  let wasVisible = false

  const finish = (): void => {
    cancelRetry?.()
    cancelRetry = undefined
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
  const watchInput = (container: HTMLElement): void => {
    if (listeningContainer === container) return
    input?.abort()
    input = new AbortController()
    listeningContainer = container
    const options = { passive: true, signal: input.signal }
    for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      container.addEventListener(event, finish, options)
    }
    // Momentum and scrollbar changes can arrive without another wheel event.
    container.addEventListener('scroll', () => {
      if (wasVisible && Math.abs(container.scrollTop - parkedTop) > 1) finish()
    }, options)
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
      anchors.set(container, TOP_ANCHOR)
      finish()
      return
    }
    const containerChanged = container !== parkedContainer
    if (containerChanged) {
      watchInput(container)
      parkedContainer = container
      wasVisible = false
      if (container.scrollTop !== anchor.scrollTop) container.scrollTop = anchor.scrollTop
      parkedTop = container.scrollTop
      anchors.set(container, { id: null, offset: 0, scrollTop: parkedTop })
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
      anchors.set(container, { id: null, offset: 0, scrollTop: parkedTop })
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
    let restored = current
    if (Math.abs(target - current) > 1) {
      restored = Math.max(0, Math.min(target, container.scrollHeight - container.clientHeight))
      container.scrollTop = restored
    }
    const aligned = Math.abs(target - restored) <= 1
    anchors.set(container, aligned
      ? { id: anchor.id, offset: anchor.offset + target - restored, scrollTop: restored }
      : { id: null, offset: 0, scrollTop: restored })
    finish()
  }
  cancelRestore = finish
  const container = findScrollContainer(instanceId)
  if (container === null || typeof ResizeObserver !== 'function') {
    attempt()
    return
  }
  watchInput(container)
  // A newly observed container is delivered after layout and before painting.
  // The timer covers a target whose hidden layout suppresses that delivery.
  const onLayout = (): void => {
    if (cancelRetry !== cancelInitial) return
    cancelInitial()
    attempt()
  }
  const resize = new ResizeObserver(onLayout)
  const timer = window.setTimeout(onLayout, RETRY_MS)
  const cancelInitial = (): void => {
    resize.disconnect()
    window.clearTimeout(timer)
  }
  cancelRetry = cancelInitial
  resize.observe(container)
}
