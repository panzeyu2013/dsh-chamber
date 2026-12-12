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
 * Native window occlusion and document visibility record explicit gaps. A
 * timer detects event-loop suspension, and bounded liveness observations share
 * a frame sample to detect a parked renderer while the timer still runs.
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
/** Default event-loop and on-demand frame sampling interval. */
export const DEFAULT_PAGE_TICK_INTERVAL_MS = 250

export type PageTickMode = 'on-demand' | 'sampled-raf' | 'raf' | 'timer' | 'off'

/** Resolve the diagnostic override, defaulting to on-demand frame samples. */
export function normalizePageTickMode(value: unknown): PageTickMode {
  return value === 'sampled-raf' || value === 'raf' || value === 'timer' || value === 'off' ? value : 'on-demand'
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
  /** Most recent page focus fact, if available. */
  readonly focused: boolean | undefined
  /** \`document.visibilityState === 'visible'\` (true when there is no document). */
  readonly visible: boolean
  /** Shell fact: the webview is loading/reloading. */
  readonly loading: boolean | undefined
}

type Gap = NonNullable<PageScheduleSnapshot['lastGap']>

interface ScheduleState {
  lastTickAt: number | null
  lastGap: Gap | null
  focused: boolean | undefined
  visible: boolean
  loading: boolean | undefined
  installed: boolean
  parkedAt: number | null
  frameRequestedAt: number | null
}

const state: ScheduleState = {
  lastTickAt: null,
  lastGap: null,
  focused: undefined,
  visible: true,
  loading: undefined,
  installed: false,
  parkedAt: null,
  frameRequestedAt: null,
}

const observations = new Set<Gap[]>()
let stopDemandFrame: (() => void) | undefined

function recordGap(gap: Gap): void {
  state.lastGap = gap
  for (const gaps of observations) gaps.push(gap)
}

/** One sample. Records a gap when the previous tick is older than the threshold. */
export function notePageTick(now: number = Date.now(), gapMs: number = PAGE_SCHEDULE_GAP_MS): void {
  const previous = state.lastTickAt
  state.lastTickAt = now
  if (previous !== null && now - previous >= gapMs) recordGap({ from: previous, to: now })
}

/** Record a page focus or loading observation. */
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

function overlaps(gap: Gap, from: number, to: number): boolean {
  return gap.from < to && gap.to > from
}

function samplesEventLoop(mode: PageTickMode): boolean {
  return mode === 'on-demand' || mode === 'timer'
}

/**
 * Did the observation overlap a visibility or sampling gap? An unfocused page
 * provides a fallback only before its first scheduling sample.
 */
export function hadSchedulingGap(from: number, to: number, now: number = Date.now()): boolean {
  const parkedAt = state.parkedAt
  if (parkedAt !== null && parkedAt < to && now > from) return true
  // Non-DOM drivers can supply visibility without a dated installation edge.
  if (!state.visible && parkedAt === null && (state.lastTickAt === null || to >= state.lastTickAt)) return true
  const requestedAt = state.frameRequestedAt
  if (requestedAt !== null && now - requestedAt >= PAGE_SCHEDULE_GAP_MS && requestedAt < to && now > from) return true
  const gap = state.lastGap
  if (gap !== null && overlaps(gap, from, to)) return true
  if (state.lastTickAt !== null) {
    // No tick inside the window at all: the page was silent across it.
    return state.lastTickAt <= to - PAGE_SCHEDULE_GAP_MS && now >= to
  }
  return state.focused === false
}

/** Hold scheduling evidence from dispatch through the end of one bounded operation. */
export function observePageScheduling(startedAt: number = Date.now()): {
  hadGap: (endedAt?: number) => boolean
  dispose: () => void
} {
  // Dispatch itself proves that the event loop is awake. Close any earlier
  // timer gap before opening the observation, even if the timer hasn't fired yet.
  if (state.installed && state.parkedAt === null && samplesEventLoop(readPageTickMode())) notePageTick(startedAt)
  const gaps: Gap[] = []
  let disposedAt: number | undefined
  observations.add(gaps)
  return {
    hadGap: (endedAt = Date.now()) => {
      const end = disposedAt === undefined ? endedAt : Math.min(endedAt, disposedAt)
      return (
        gaps.some(gap => overlaps(gap, startedAt, end)) ||
        (disposedAt === undefined && hadSchedulingGap(startedAt, end))
      )
    },
    dispose: () => {
      if (!observations.delete(gaps)) return
      const now = Date.now()
      disposedAt = now
      if (state.parkedAt !== null) gaps.push({ from: state.parkedAt, to: now })
      const tick = state.lastTickAt
      if (tick !== null && now - tick >= PAGE_SCHEDULE_GAP_MS) gaps.push({ from: tick, to: now })
      const requestedAt = state.frameRequestedAt
      if (requestedAt !== null && now - requestedAt >= PAGE_SCHEDULE_GAP_MS) gaps.push({ from: requestedAt, to: now })
      if (observations.size === 0) stopDemandFrame?.()
    },
  }
}

/** Test seam: forget everything (never used in production paths). */
export function resetPageScheduleForTests(): void {
  state.lastTickAt = null
  state.lastGap = null
  state.focused = undefined
  state.visible = true
  state.loading = undefined
  state.parkedAt = null
  state.frameRequestedAt = null
  observations.clear()
}

/**
 * Install the event-loop sampler and visibility listeners once.
 * Returns a disposer; the App calls this once at boot.
 */
export function startPageScheduleProbe(shellVisibility?: {
  current: () => boolean
  subscribe: (listener: () => void) => () => void
}): () => void {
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
  let timer: ReturnType<typeof setTimeout> | undefined
  let frame: { handle: number; mode: PageTickMode } | undefined
  let disposed = false
  const raf = global.requestAnimationFrame?.bind(global)
  if (raf === undefined) return () => {}
  state.installed = true
  const doc = global.document
  if (doc?.visibilityState !== undefined) state.visible = doc.visibilityState === 'visible'
  // One-shot initial focus fact: a page launched unfocused never fires blur, so without
  // this the state would stay `undefined` (hadSchedulingGap then treats a genuinely
  // unscheduled window as a real source failure). The focus/blur listeners below keep it
  // current afterwards — no per-frame read needed.
  if (typeof doc?.hasFocus === 'function') noteFocus(doc.hasFocus())
  const windowLike = globalThis as {
    addEventListener?: (t: string, l: () => void) => void
    removeEventListener?: (t: string, l: () => void) => void
  }
  const visible = (): boolean => state.visible && (shellVisibility?.current() ?? true)
  if (!visible()) state.parkedAt = Date.now()
  const schedule = (): void => {
    if (disposed || !visible()) return
    const mode = readPageTickMode()
    if (mode === 'raf') {
      requestFrame(mode)
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      if (mode === 'sampled-raf') {
        requestFrame(mode)
        return
      }
      if (samplesEventLoop(mode)) notePageTick()
      if (mode === 'on-demand' && observations.size > 0) requestFrame(mode)
      schedule()
    }, readPageTickIntervalMs())
  }
  const finishFrame = (now: number): void => {
    const requestedAt = state.frameRequestedAt
    state.frameRequestedAt = null
    if (requestedAt !== null && now - requestedAt >= PAGE_SCHEDULE_GAP_MS) recordGap({ from: requestedAt, to: now })
  }
  const requestFrame = (mode: PageTickMode): void => {
    if (frame?.mode === mode) return
    cancelFrame()
    const pending = { handle: 0, mode }
    frame = pending
    state.frameRequestedAt = Date.now()
    pending.handle = raf(() => {
      if (frame !== pending) return
      frame = undefined
      finishFrame(Date.now())
      if (mode !== 'on-demand') {
        notePageTick()
        schedule()
      }
    })
  }
  const cancelFrame = (): void => {
    if (frame === undefined) return
    const { handle } = frame
    frame = undefined
    finishFrame(Date.now())
    global.cancelAnimationFrame?.(handle)
  }
  stopDemandFrame = () => {
    if (frame?.mode === 'on-demand') cancelFrame()
  }
  const cancelTick = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    cancelFrame()
  }
  schedule()
  const onVisibility = (): void => {
    if (doc?.visibilityState !== undefined) noteVisibility(doc.visibilityState === 'visible')
    const now = Date.now()
    if (visible()) {
      const parkedAt = state.parkedAt
      if (parkedAt === null) return
      state.parkedAt = null
      if (now - parkedAt >= PAGE_SCHEDULE_GAP_MS) recordGap({ from: parkedAt, to: now })
      if (samplesEventLoop(readPageTickMode())) state.lastTickAt = now
      schedule()
    } else if (state.parkedAt === null) {
      // The visibility callback is a turn of the event loop. Capture any
      // suspension leading up to it before pausing and resetting the timer.
      if (samplesEventLoop(readPageTickMode())) notePageTick(now)
      state.parkedAt = now
      cancelTick()
    }
  }
  const onFocus = (): void => {
    noteFocus(true)
  }
  const onBlur = (): void => {
    noteFocus(false)
  }
  doc?.addEventListener?.('visibilitychange', onVisibility)
  windowLike.addEventListener?.('focus', onFocus)
  windowLike.addEventListener?.('blur', onBlur)
  const unsubscribe = shellVisibility?.subscribe(onVisibility)
  return () => {
    if (disposed) return
    disposed = true
    state.installed = false
    cancelTick()
    stopDemandFrame = undefined
    state.parkedAt = null
    unsubscribe?.()
    doc?.removeEventListener?.('visibilitychange', onVisibility)
    windowLike.removeEventListener?.('focus', onFocus)
    windowLike.removeEventListener?.('blur', onBlur)
  }
}
