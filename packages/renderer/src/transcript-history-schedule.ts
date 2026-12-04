import { shouldRunBackgroundPhase } from './background-phase.ts'
import { afterNextPaint } from './frame-coalescer.ts'
import type { ViewStore } from './host/view-store.ts'
import { subscribeShellVisibility } from './shell-visibility.ts'

type Cancel = () => void
type ScheduleHistory = (source: string, run: () => void) => Cancel

interface HistorySurface {
  visible(): boolean
  observe(onPhase: () => void, onInput: () => void): Cancel
  afterPaint(run: () => void): Cancel
  now(): number
}

const inputEvents = ['wheel', 'touchmove', 'scroll', 'keydown', 'beforeinput', 'compositionupdate'] as const
const surface: HistorySurface = {
  visible: () => shouldRunBackgroundPhase(document.visibilityState),
  observe(onPhase, onInput) {
    const unsubscribe = subscribeShellVisibility(onPhase)
    document.addEventListener('visibilitychange', onPhase)
    for (const type of inputEvents) document.addEventListener(type, onInput, { capture: true, passive: true })
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', onPhase)
      for (const type of inputEvents) document.removeEventListener(type, onInput, true)
    }
  },
  afterPaint: run => afterNextPaint(run, { requireFrame: true }),
  now: () => performance.now(),
}

/** Only older, already received history is admitted here. Live events, the
 * first visible tail, composer state and saved-position restoration remain owned
 * by their respective source and session. */
export function createTranscriptHistorySchedule(store: ViewStore, page: HistorySurface): ScheduleHistory {
  const queue = new Set<{ source: string; run: () => void; firstDeferred?: number }>()
  let stopObserving: Cancel | undefined
  let cancelPaint: Cancel | undefined
  let lastInput = -Infinity
  function eligible() {
    if (!page.visible()) return
    const { active, painted } = store.getSnapshot()
    for (const work of queue) if (work.source === painted || work.source === active) return work
  }
  function refresh(): void {
    if (queue.size === 0) {
      stopObserving?.()
      stopObserving = undefined
      lastInput = -Infinity
    }
    if (eligible() === undefined) {
      cancelPaint?.()
      cancelPaint = undefined
    } else {
      cancelPaint ??= page.afterPaint(deliver)
    }
  }
  function deliver(): void {
    cancelPaint = undefined
    // Visibility and the selected/painted pair may change between frame and task.
    const work = eligible()
    if (work === undefined) { refresh(); return }
    const now = page.now()
    // Give a gesture or IME edit a quiet interval. A reader scrolling toward
    // the temporary head must also be able to reach the rest of the transcript.
    if (now - lastInput < 80) {
      work.firstDeferred ??= now
      if (now - work.firstDeferred < 250) { refresh(); return }
    }
    queue.delete(work)
    try { work.run() } finally { refresh() }
  }
  return (source, run) => {
    const work = { source, run }
    queue.add(work)
    if (stopObserving === undefined) {
      const unsubscribeView = store.subscribe(refresh)
      const unsubscribePage = page.observe(refresh, () => { lastInput = page.now() })
      stopObserving = () => { unsubscribeView(); unsubscribePage() }
    }
    refresh()
    return () => {
      if (queue.delete(work)) refresh()
    }
  }
}

const schedules = new WeakMap<ViewStore, ScheduleHistory>()

/** All resident contexts in this page share one history publication per paint. */
export function scheduleTranscriptHistory(store: ViewStore, source: string, run: () => void): Cancel {
  let schedule = schedules.get(store)
  if (schedule === undefined) {
    schedule = createTranscriptHistorySchedule(store, surface)
    schedules.set(store, schedule)
  }
  return schedule(source, run)
}
