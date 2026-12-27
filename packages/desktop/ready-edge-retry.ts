/**
 * ready-edge-retry.ts —— G-11.3 ready 边沿 gateway 插件同步的有界重试调度器。
 *
 * 手动 `desktop_gateway_plugin_sync` IPC 的 `syncGatewayChamberPluginsFor` 契约不变；
 * 自动 ready 边沿的同步经外层观察结果 `{ ok, targetFingerprint, error? }` 进入本调度器：
 * 首次立即尝试 + 最多 3 次重试（1s/5s/15s，共最多 4 次），单飞合并同一目标、按目标
 * fingerprint supersede（reseed/removal 取消旧目标定时器），quit/stop 取消，最终失败保留
 * 手动入口并记录诊断；永不阻塞 ready 投影。
 */

export interface ReadyEdgeSyncObservation {
  ok: boolean
  targetFingerprint: string | null
  error?: string
}

export const READY_EDGE_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000]

export interface ReadyEdgeRetryDeps {
  sync(id: string, expectedFingerprint: string): Promise<ReadyEdgeSyncObservation | null>
  isQuitting(): boolean
  log?(level: 'log' | 'warn' | 'error', message: string): void
  delaysMs?: readonly number[]
  setTimer?(callback: () => void, delayMs: number): unknown
  clearTimer?(handle: unknown): void
}

export interface ReadyEdgeRetryScheduler {
  /** Ready edge for one target fingerprint: immediate attempt + bounded retries on failure. */
  trigger(id: string, targetFingerprint: string): void
  /** Target removed/reseeded: drop the current timer and ignore in-flight results. */
  cancel(id: string): void
  dispose(): void
  pendingCount(): number
}

interface TargetState {
  readonly fingerprint: string
  timer: unknown
  retriesUsed: number
  inFlight: boolean
  superseded: boolean
}

export function createReadyEdgeRetryScheduler(deps: ReadyEdgeRetryDeps): ReadyEdgeRetryScheduler {
  const states = new Map<string, TargetState>()
  let disposed = false
  const log = (level: 'log' | 'warn' | 'error', message: string): void => {
    try {
      deps.log?.(level, message)
    } catch {
      /* logging boundary */
    }
  }
  const clearTimer = (handle: unknown): void => {
    if (handle === null) return
    try {
      ;(deps.clearTimer ?? ((value: unknown) => clearTimeout(value as ReturnType<typeof setTimeout>)))(handle)
    } catch {
      /* timer already fired */
    }
  }
  const isActive = (id: string, state: TargetState): boolean =>
    !disposed && !deps.isQuitting() && !state.superseded && states.get(id) === state
  const fail = (id: string, state: TargetState, detail: string): void => {
    if (!isActive(id, state)) return
    const delays = deps.delaysMs ?? READY_EDGE_RETRY_DELAYS_MS
    if (state.retriesUsed >= delays.length) {
      states.delete(id)
      log(
        'warn',
        `ready-edge gateway plugin sync exhausted for ${id} after ${delays.length + 1} attempts: ${detail}; the manual sync entry remains available`,
      )
      return
    }
    const delay = delays[state.retriesUsed]!
    state.retriesUsed += 1
    const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
    state.timer = setTimer(() => {
      state.timer = null
      if (!isActive(id, state)) return
      runAttempt(id, state)
    }, delay)
    const timer = state.timer as { unref?: () => void } | null
    timer?.unref?.()
  }
  const runAttempt = (id: string, state: TargetState): void => {
    if (!isActive(id, state)) return
    if (state.inFlight) return
    state.inFlight = true
    void Promise.resolve()
      // Cancellation, replacement and exit can occur before this microtask.
      .then(() => (isActive(id, state) ? deps.sync(id, state.fingerprint) : null))
      .then(observation => {
        state.inFlight = false
        if (!isActive(id, state)) return
        if (observation === null) {
          // The leg has no live committed target: the next ready edge re-triggers.
          states.delete(id)
          return
        }
        if (observation.targetFingerprint !== null && observation.targetFingerprint !== state.fingerprint) {
          log('log', `ready-edge gateway plugin sync superseded for ${id}; dropping stale target retries`)
          states.delete(id)
          return
        }
        if (observation.ok) {
          states.delete(id)
          return
        }
        fail(id, state, observation.error ?? 'sync failed')
      })
      .catch(error => {
        state.inFlight = false
        if (!isActive(id, state)) return
        fail(id, state, error instanceof Error ? error.message : String(error))
      })
  }
  return {
    trigger(id, targetFingerprint) {
      if (disposed || deps.isQuitting()) return
      const existing = states.get(id)
      if (existing !== undefined) {
        if (existing.fingerprint === targetFingerprint) return
        // Supersede: a reseed/target move cancels the old target's timer and in-flight result.
        existing.superseded = true
        clearTimer(existing.timer)
        existing.timer = null
        states.delete(id)
      }
      const state: TargetState = {
        fingerprint: targetFingerprint,
        timer: null,
        retriesUsed: 0,
        inFlight: false,
        superseded: false,
      }
      states.set(id, state)
      runAttempt(id, state)
    },
    cancel(id) {
      const state = states.get(id)
      if (state === undefined) return
      state.superseded = true
      clearTimer(state.timer)
      state.timer = null
      states.delete(id)
    },
    dispose() {
      disposed = true
      for (const id of [...states.keys()]) this.cancel(id)
    },
    pendingCount() {
      return states.size
    },
  }
}
