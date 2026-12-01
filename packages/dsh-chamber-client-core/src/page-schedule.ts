/**
 * The page's own scheduling record (design 14 §D4 的证据有效性层).
 *
 * WebKit throttles (and can suspend) a WKWebView whose window is occluded or
 * unfocused while \`document.visibilityState\` still reports \`visible\` — so a wall-clock
 * deadline inside the page can expire while the page never got a turn to run. Every
 * chamber liveness deadline asks this module first: if the page was demonstrably not
 * scheduled inside the observation window, the deadline is NOT evidence about the
 * source (\`dsh-stream-state/evidence.ts\` classifies it as \`unscheduled\`).
 *
 * Evidence sources, in priority order:
 *  1. the shell's hostFacts push (\`focused\`/\`webViewLoading\` — the native truth about the
 *     window, not the page's own guess);
 *  2. \`document.visibilityState\`;
 *  3. a sampled render heartbeat: each low-frequency timer asks for one
 *     animation frame, so a renderer that cannot reach a frame leaves evidence.
 *
 * Framework-free and storage-free. Non-DOM hosts drive the observation methods
 * directly.
 */

/** A gap at or above this is a scheduling gap, allowing several missed samples. */
export const PAGE_SCHEDULE_GAP_MS = 1_000

/**
 * Devtools overrides for the sampled render probe (design 14 §D4).
 * "raf" runs on every frame, "timer" samples the event loop, and "off" suppresses samples.
 */
export const PAGE_TICK_MODE_KEY = '__dshChamberPageTickMode'
/** Sampled-rAF and timer interval override in ms. Values outside [16, 5000] use the default. */
export const PAGE_TICK_INTERVAL_KEY = '__dshChamberPageTickIntervalMs'
/** Default interval for the sampled render probe and the timer diagnostic. */
export const DEFAULT_PAGE_TICK_INTERVAL_MS = 250

export type PageTickMode = 'sampled-raf' | 'raf' | 'timer' | 'off'

/** Resolve the diagnostic override, defaulting to the sampled render probe. */
export function normalizePageTickMode(value: unknown): PageTickMode {
  return value === 'raf' || value === 'timer' || value === 'off' ? value : 'sampled-raf'
}

/** Normalize the timer interval global (invalid = default). */
export function normalizePageTickIntervalMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 16 && value <= 5_000
    ? value
    : DEFAULT_PAGE_TICK_INTERVAL_MS
}

function readPageTickMode(): PageTickMode {
  return normalizePageTickMode((globalThis as Record<string, unknown>)[PAGE_TICK_MODE_KEY])
}

function readPageTickIntervalMs(): number {
  return normalizePageTickIntervalMs((globalThis as Record<string, unknown>)[PAGE_TICK_INTERVAL_KEY])
}

export interface PageScheduleSnapshot {
  /** Last tick observed by this module (ms, \`Date.now()\` clock), null before the first. */
  readonly lastTickAt: number | null
  /** Last gap detected on resume (null when no gap has been seen since the last reset). */
  readonly lastGap: { readonly from: number; readonly to: number } | null
  /** Native window focus fact pushed by the shell (undefined = the shell never said). */
  readonly focused: boolean | undefined
  /** \`document.visibilityState === 'visible'\` (true when there is no document). */
  readonly visible: boolean
  /** Shell fact: the webview is loading/reloading. */
  readonly loading: boolean | undefined
}

interface ScheduleState {
  lastTickAt: number | null
  lastGap: { from: number; to: number } | null
  focused: boolean | undefined
  visible: boolean
  loading: boolean | undefined
  installed: boolean
}

const state: ScheduleState = {
  lastTickAt: null,
  lastGap: null,
  focused: undefined,
  visible: true,
  loading: undefined,
  installed: false,
}

/** One sample. Records a gap when the previous tick is older than the threshold. */
export function notePageTick(now: number = Date.now(), gapMs: number = PAGE_SCHEDULE_GAP_MS): void {
  const previous = state.lastTickAt
  state.lastTickAt = now
  if (previous !== null && now - previous >= gapMs) state.lastGap = { from: previous, to: now }
}

/** Shell hostFacts push (\`focused\`/webViewLoading). */
export function noteFocus(focused: boolean | undefined = undefined, loading: boolean | undefined = undefined): void {
  if (focused !== undefined) state.focused = focused
  if (loading !== undefined) state.loading = loading
}

/** \`document.visibilitychange\`. */
export function noteVisibility(visible: boolean): void {
  state.visible = visible
}

export function pageScheduleSnapshot(): PageScheduleSnapshot {
  return {
    lastTickAt: state.lastTickAt,
    lastGap: state.lastGap === null ? null : { ...state.lastGap },
    focused: state.focused,
    visible: state.visible,
    loading: state.loading,
  }
}

/**
 * Was the page demonstrably NOT scheduled inside \`[from, to]\`? Conservative: only
 * returns true on positive evidence (unfocused window, hidden document, or a tick
 * gap overlapping the window). An unknown state answers \`false\` — an unproven gap must
 * never excuse a real source failure.
 */
export function hadSchedulingGap(from: number, to: number, now: number = Date.now()): boolean {
  if (state.visible === false) {
    // The document is hidden now; only claim the window if some of it is in the gap
    // (we cannot date the visibility change, so treat a hidden document as evidence
    // for any window that ends at/after the last tick).
    return state.lastTickAt === null || to >= state.lastTickAt
  }
  const gap = state.lastGap
  if (gap !== null && gap.from <= to && gap.to >= from) return true
  if (state.lastTickAt !== null) {
    // No tick inside the window at all: the page was silent across it.
    if (state.lastTickAt < to - PAGE_SCHEDULE_GAP_MS && now >= to) return true
  } else if (state.focused === false) {
    return true
  }
  return state.focused === false && to >= now - PAGE_SCHEDULE_GAP_MS
}

/** Test seam: forget everything (never used in production paths). */
export function resetPageScheduleForTests(): void {
  state.lastTickAt = null
  state.lastGap = null
  state.focused = undefined
  state.visible = true
  state.loading = undefined
}

/**
 * Install the sampled render heartbeat and visibility listener once.
 * Returns a disposer; the App calls this once at boot.
 */
export function startPageScheduleProbe(): () => void {
  if (state.installed) return () => {}
  const global = globalThis as {
    requestAnimationFrame?: (cb: (t: number) => void) => number
    cancelAnimationFrame?: (handle: number) => void
    document?: {
      visibilityState?: string
      hasFocus?: () => boolean
      addEventListener?: (t: string, l: () => void) => void
      removeEventListener?: (t: string, l: () => void) => void
    }
  }
  const raf = global.requestAnimationFrame
  let timer: ReturnType<typeof setTimeout> | undefined
  let rafHandle: number | undefined
  let disposed = false
  if (typeof raf !== 'function') return () => {}
  state.installed = true
  const doc = global.document
  if (doc?.visibilityState !== undefined) state.visible = doc.visibilityState === 'visible'
  // One-shot initial focus fact: a page launched unfocused never fires blur, so without
  // this the state would stay `undefined` (hadSchedulingGap then treats a genuinely
  // unscheduled window as a real source failure). The focus/blur listeners below keep it
  // current afterwards — no per-frame read needed.
  if (typeof doc?.hasFocus === 'function') noteFocus(doc.hasFocus())
  const windowLike = globalThis as { addEventListener?: (t: string, l: () => void) => void, removeEventListener?: (t: string, l: () => void) => void }
  const schedule = (): void => {
    if (disposed || !state.visible) return
    const mode = readPageTickMode()
    if (mode === 'raf') {
      rafHandle = raf(loop)
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      if (mode === 'sampled-raf') rafHandle = raf(loop)
      else if (mode === 'timer') loop()
      else schedule()
    }, readPageTickIntervalMs())
  }
  const loop = (): void => {
    rafHandle = undefined
    if (disposed || !state.visible) return
    notePageTick()
    schedule()
  }
  const cancelTick = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    if (rafHandle !== undefined) global.cancelAnimationFrame?.(rafHandle)
    timer = undefined
    rafHandle = undefined
  }
  schedule()
  const onVisibility = (): void => {
    const visible = doc?.visibilityState === 'visible'
    if (visible === state.visible) return
    noteVisibility(visible)
    cancelTick()
    if (visible) schedule()
  }
  const onFocus = (): void => { noteFocus(true) }
  const onBlur = (): void => { noteFocus(false) }
  doc?.addEventListener?.('visibilitychange', onVisibility)
  windowLike.addEventListener?.('focus', onFocus)
  windowLike.addEventListener?.('blur', onBlur)
  return () => {
    disposed = true
    state.installed = false
    cancelTick()
    doc?.removeEventListener?.('visibilitychange', onVisibility)
    windowLike.removeEventListener?.('focus', onFocus)
    windowLike.removeEventListener?.('blur', onBlur)
  }
}
