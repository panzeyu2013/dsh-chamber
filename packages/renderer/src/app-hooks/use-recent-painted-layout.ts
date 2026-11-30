import { useEffect, useState } from 'react'
import type { FactsSnapshot } from '../host/facts-store.ts'
import type { ViewStore } from '../host/view-store.ts'
import { shouldRunBackgroundPhase } from '../background-phase.ts'
import { subscribeShellVisibility } from '../shell-visibility.ts'

const LAYOUT_GRACE_MS = 3_000

/** Keep one recently viewed, idle Swift shell laid out during a quick return. */
export function useRecentPaintedLayout(
  viewStore: ViewStore,
  runtime: FactsSnapshot['runtime'],
  memoryAllowsLayout: boolean,
): string | undefined {
  const recent = typeof window !== 'undefined' && window.dshChamber?.browser !== undefined
    ? viewStore.getLastHidden()
    : undefined
  const [released, setReleased] = useState<typeof recent>()
  const canRetain = memoryAllowsLayout && typeof document !== 'undefined' && shouldRunBackgroundPhase(document.visibilityState)
  const report = recent === undefined ? undefined : runtime[recent.sourceId]
  const row = report?.current === undefined ? undefined : report.sessions[report.current]
  const idle = row !== undefined && row.running !== true && (row.runningSubagents ?? 0) === 0

  useEffect(() => {
    if (recent === undefined || recent === released) return
    const release = (): void => { setReleased(recent) }
    if (!canRetain || !idle) {
      release()
      return
    }
    const check = (): void => { if (!shouldRunBackgroundPhase(document.visibilityState)) release() }
    const timer = window.setTimeout(release, LAYOUT_GRACE_MS)
    const unsubscribe = subscribeShellVisibility(check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearTimeout(timer)
      unsubscribe()
      document.removeEventListener('visibilitychange', check)
    }
  }, [recent, released, canRetain, idle])

  return canRetain && idle && recent !== released ? recent?.sourceId : undefined
}
