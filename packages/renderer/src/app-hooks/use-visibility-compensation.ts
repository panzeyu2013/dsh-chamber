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
import { shouldRunBackgroundPhase } from '../background-phase.ts'
import { excludeHiddenPushSilence, type SourceLedger } from '../host/source-ledger.ts'
import { afterNextPaint } from '../frame-coalescer.ts'
import { subscribeShellVisibility } from '../shell-visibility.ts'

/** 同一恢复边沿可能同时到达页面 visibilitychange 与宿主事件；一轮补偿只跑一次。 */
const COMPENSATION_DEDUPE_MS = 250
const MAINTENANCE_DELAY_MS = 120

export interface VisibilityCompensationInputs {
  runStalenessWatchdogRef: { current: () => void }
  snapshotAtRef: SourceLedger['snapshotAt']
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
    runStalenessWatchdogRef, snapshotAtRef, reconcileFactsRef, refreshConnectionsRef, refreshRemotesRef,
    probeManagedRuntimeRef, drainPrewarmRef, reclaimHiddenViewsRef,
  } = inputs
  useEffect(() => {
    let compensationTimer: number | undefined
    let cancelPaint: (() => void) | undefined
    let generation = 0
    let lastCompensationAt = Number.NEGATIVE_INFINITY
    // 相位边沿记忆：mount 时的相位即基准；只有相位 false→true 才开启新一轮补偿
    // （壳事件同时承载 active，应用激活变化不得重跑补偿轮）。
    let lastPhase = shouldRunBackgroundPhase(document.visibilityState)
    let hiddenAt = lastPhase ? undefined : Date.now()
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
      // An overdue interval can run before the deferred compensation.
      if (hiddenAt !== undefined) {
        excludeHiddenPushSilence(snapshotAtRef.current, hiddenAt, now)
        hiddenAt = undefined
      }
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
          void probeManagedRuntimeRef.current().then(() => {
            if (!current()) return
            compensationTimer = window.setTimeout(() => {
              compensationTimer = undefined
              if (!current()) return
              drainPrewarmRef.current()
              reclaimHiddenViewsRef.current()
            }, 0)
          }).catch(() => undefined)
        }, MAINTENANCE_DELAY_MS)
      })
    }
    // 两源共用同一段相位边沿判定（谓词统一在 background-phase；不在这里读 detail 或
    // 另开第二前台门）：只有相位 false→true 才补偿一轮。壳可见性（orderOut / 最小化 /
    // Cmd+H / 遮挡 / 另一 Space）不产生页面 visibilitychange，两源必须走同一函数。
    const notePhaseEdge = (): void => {
      const phase = shouldRunBackgroundPhase(document.visibilityState)
      if (phase && !lastPhase) compensate()
      if (!phase && lastPhase) {
        hiddenAt = Date.now()
        cancelCompensation()
      }
      lastPhase = phase
    }
    const unsubscribeShell = subscribeShellVisibility(notePhaseEdge)
    document.addEventListener('visibilitychange', notePhaseEdge)
    return () => {
      cancelCompensation()
      unsubscribeShell()
      document.removeEventListener('visibilitychange', notePhaseEdge)
    }
  }, [snapshotAtRef])
}
