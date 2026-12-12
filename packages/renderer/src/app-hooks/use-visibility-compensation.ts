/**
 * Foreground-resume compensation starts after a paint opportunity. The watchdog and
 * facts run first, connections and registry follow. Only after the
 * managed-runtime probe settles and one macrotask passes (React commits the probe's state
 * on the next macrotask) - drains the prewarm queue and runs the conditional hang/harvest
 * sweep. Skipped
 * probes during hidden time would otherwise let the drain act on a stale projection.
 * Split out of App.tsx (B1-3g); all dependencies arrive as refs.
 *
 * Both edges (page visibilitychange and the shell's visible edge) are PHASE edges: only a
 * false -> true transition of the unified phase predicate (document visible and the shell
 * window visible/not occluded) starts one round, so an application-activation-only change
 * (Cmd+Tab; the shell event now also carries `active`) never reruns the compensation round.
 * The predicate still runs inside `compensate` before the 250ms dedupe so an edge that
 * arrives while the shell is still hidden never consumes the dedupe slot of the real shell
 * resume edge (P2-2).
 */
import { useEffect } from 'react'
import { shouldRunBackgroundPhase, subscribeForegroundPhase } from '../background-phase.ts'
import { afterNextPaint } from '../frame-coalescer.ts'

/** 同一恢复边沿可能同时到达页面 visibilitychange 与宿主事件；一轮补偿只跑一次。 */
const COMPENSATION_DEDUPE_MS = 250
const MAINTENANCE_DELAY_MS = 120

export interface VisibilityCompensationInputs {
  runStalenessWatchdogRef: { current: () => void }
  refreshConnectionsRef: { current: () => Promise<unknown> }
  refreshRemotesRef: { current: () => Promise<unknown> }
  probeManagedRuntimeRef: { current: () => Promise<unknown> }
  drainPrewarmRef: { current: () => void }
  reclaimHiddenViewsRef: { current: () => void }
  /** 相位恢复时补一轮事实/mux 对账（use-session-facts-lifecycle 注册；它不自建相位边沿）。 */
  reconcileFactsRef: { current: () => void }
}

export function useVisibilityCompensation(inputs: VisibilityCompensationInputs): void {
  const {
    runStalenessWatchdogRef,
    reconcileFactsRef,
    refreshConnectionsRef,
    refreshRemotesRef,
    probeManagedRuntimeRef,
    drainPrewarmRef,
    reclaimHiddenViewsRef,
  } = inputs
  useEffect(() => {
    let compensationTimer: number | undefined
    let cancelPaint: (() => void) | undefined
    let generation = 0
    let lastCompensationAt = Number.NEGATIVE_INFINITY
    const cancelCompensation = (): void => {
      generation += 1
      cancelPaint?.()
      cancelPaint = undefined
      if (compensationTimer !== undefined) window.clearTimeout(compensationTimer)
      compensationTimer = undefined
      lastCompensationAt = Number.NEGATIVE_INFINITY
    }
    const compensate = (): void => {
      // 统一前台相位门（页面可见 ∧ 壳窗口可见未遮挡，D2；不在这里另读第二份事实）：
      // 必须在记去重时间戳**之前**判——页面可见边沿可能先到而壳事实仍 hidden（此时
      // probe/drain 都会被相位门拒绝），若先记 lastCompensationAt，<250ms 内真正的壳
      // 恢复边沿会被当成重复吞掉，该轮 drain/harvest 延后（P2-2）。
      if (!shouldRunBackgroundPhase(document.visibilityState)) return
      const now = Date.now()
      if (now - lastCompensationAt < COMPENSATION_DEDUPE_MS) return
      lastCompensationAt = now
      const owner = ++generation
      const current = (): boolean => generation === owner && shouldRunBackgroundPhase(document.visibilityState)
      cancelPaint = afterNextPaint(() => {
        cancelPaint = undefined
        if (!current()) return
        runStalenessWatchdogRef.current()
        reconcileFactsRef.current()
        compensationTimer = window.setTimeout(() => {
          compensationTimer = undefined
          if (!current()) return
          void refreshConnectionsRef.current()
          void refreshRemotesRef.current()
          // Wait a task after the probe so React can commit its projection before prewarm.
          void probeManagedRuntimeRef
            .current()
            .then(() => {
              if (!current()) return
              compensationTimer = window.setTimeout(() => {
                compensationTimer = undefined
                if (!current()) return
                drainPrewarmRef.current()
                reclaimHiddenViewsRef.current()
              }, 0)
            })
            .catch(() => undefined)
        }, MAINTENANCE_DELAY_MS)
      })
    }
    const unsubscribe = subscribeForegroundPhase(visible => {
      if (visible) compensate()
      else cancelCompensation()
    })
    return () => {
      unsubscribe()
      cancelCompensation()
    }
  }, [
    drainPrewarmRef,
    probeManagedRuntimeRef,
    reclaimHiddenViewsRef,
    reconcileFactsRef,
    refreshConnectionsRef,
    refreshRemotesRef,
    runStalenessWatchdogRef,
  ])
}
