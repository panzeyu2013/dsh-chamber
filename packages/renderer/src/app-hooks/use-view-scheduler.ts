/** Source boot scheduling, temporary boot cleanup and explicit UI release. */
import { useCallback, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react'
import { withoutRemovedSourceIds, withoutRemovedSourceKeys } from '../aggregate-refresh.ts'
import type { ViewStore } from '../host/view-store.ts'
import {
  HARVEST_ABANDON_MS,
  harvestAbandoned,
  harvestAttemptStarted,
  harvestDeadlinePassed,
  harvestParked,
  harvestParkedRecord,
  harvestPending,
  harvestRetryDue,
  pickPrewarmTarget,
  prewarmCandidates,
  type HarvestRecord,
} from '../baseline-harvest.ts'
import { shouldRunBackgroundPhase } from '../background-phase.ts'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { frameText, readDocumentLocale } from '../locales.ts'
import { recordPrewarm } from '../prewarm-ledger.ts'
import { disposeInstanceShell, hasRegisteredInstanceShell, isSettledShellState, type ShellState } from '../shell.ts'
import { instanceBasePath, instanceConnected, sourceIdForInstance } from '../transport-source.ts'
import {
  intentPrewarmSpent,
  linkReady,
  managedRuntimeUnusable,
  type IntentPrewarmBudget,
} from '@dsh-chamber/dsh-chamber-client-core'
import type { MapLedgerView, SetLedgerView } from '@dsh-chamber/dsh-stream-state'
import type { SshInstanceSpec, SshStatusProjection } from '../global.d.ts'
export type ViewReclaimReason = 'release' | 'harvest' | 'abandon'

export interface ViewSchedulerDeps {
  activeView: string
  paintedView: string
  managedRuntime: Record<string, string | null>
  mountedViews: string[]
  remoteInstances: SshInstanceSpec[]
  remoteStatus: Record<string, SshStatusProjection>
  shellStates: Record<string, ShellState>
  setMountedViews: Dispatch<SetStateAction<string[]>>
  setRetryTokens: Dispatch<SetStateAction<Record<string, number>>>
  setShellStates: Dispatch<SetStateAction<Record<string, ShellState>>>
  abandonedViewsRef: { current: MapLedgerView }
  autoPrewarmedRef: { current: SetLedgerView }
  /** 忘记一个源的降级自愈 once-per-ready-epoch 标记（App 提供：dispatchLifecycle(id,{kind:'retryForgotten'})）。 */
  forgetDegradedRetry: (id: string) => void
  harvestCandidatesRef: { current: Set<string> }
  harvestIntentRef: { current: Set<string> }
  harvestStateRef: { current: Record<string, HarvestRecord> }
  intentBudgetRef: { current: IntentPrewarmBudget }
  intentPriorityRef: { current: Set<string> }
  localSettledRef: { current: boolean }
  viewStore: ViewStore
  pendingViewRef: { current: string | null }
  prewarmEligibleRef: { current: Set<string> }
  prewarmInflightRef: { current: string | null }
  prewarmQueueRef: { current: string[] }
  prewarmSuppressedRef: { current: SetLedgerView }
  reclaimViewRef: { current: (id: string, reason: ViewReclaimReason) => boolean }
  settingsTargetRef: { current: string | undefined }
  viewBootStartedAtRef: { current: Record<string, number> }
  MAX_PREWARMED_REMOTE_VIEWS: number
}

export interface ViewScheduler {
  prewarmEligible: ReadonlySet<string>
  drainPrewarm: () => void
  reclaimView: (id: string, reason: ViewReclaimReason) => boolean
  handleInstanceSettled: (instanceId: string) => void
  handleShellState: (instanceId: string, state: ShellState) => void
  watchdogNeeded: boolean
  reclaimHiddenViewsRef: { current: () => void }
  drainPrewarmRef: { current: () => void }
}

export function useViewScheduler(deps: ViewSchedulerDeps): ViewScheduler {
  const {
    activeView,
    paintedView,
    managedRuntime,
    mountedViews,
    remoteInstances,
    remoteStatus,
    shellStates,
    setMountedViews,
    setRetryTokens,
    setShellStates,
    abandonedViewsRef,
    viewStore,
    autoPrewarmedRef,
    forgetDegradedRetry,
    harvestCandidatesRef,
    harvestIntentRef,
    harvestStateRef,
    intentBudgetRef,
    intentPriorityRef,
    localSettledRef,
    pendingViewRef,
    prewarmEligibleRef,
    prewarmInflightRef,
    prewarmQueueRef,
    prewarmSuppressedRef,
    reclaimViewRef,
    settingsTargetRef,
    viewBootStartedAtRef,
    MAX_PREWARMED_REMOTE_VIEWS,
  } = deps
  const prewarmEligible = useMemo(() => {
    const liveRemoteIds = new Set(remoteInstances.map(sourceIdForInstance))
    for (const id of autoPrewarmedRef.current) {
      if (!liveRemoteIds.has(id)) autoPrewarmedRef.current.delete(id)
    }
    const mounted = new Set(mountedViews)
    const liveAutoPrewarmed = mountedViews.filter(
      id => id !== activeView && autoPrewarmedRef.current.has(id) && shellStates[id]?.error == null,
    ).length
    const warmRemaining = Math.max(0, MAX_PREWARMED_REMOTE_VIEWS - liveAutoPrewarmed)
    const readyUnmountedIds = remoteInstances
      // `linkReady`（ready 且链路非 down）+ instanceConnected：kind 切换后 remoteStatus 可能
      // 残留旧 READY 投影；down 链路的新请求被代理快速拒绝，prewarm/harvest 只会白烧 503 预算。
      .filter(
        instance =>
          linkReady(remoteStatus[instance.id]) && instanceConnected(instance.kind, null, remoteStatus, instance.id),
      )
      // 托管 dsh 终态停机的 gateway 源不预热/不收割：boot 必然失败（网关 503），
      // 只会白烧尝试并占唯一后台槽；用户启动托管 dsh 后本门随 15s 探针自动放开。
      .filter(
        instance =>
          !(instance.kind === 'gateway' && managedRuntimeUnusable(managedRuntime[sourceIdForInstance(instance)])),
      )
      .map(sourceIdForInstance)
      .filter(id => !mounted.has(id))
    const harvestIds = readyUnmountedIds.filter(id => harvestPending(harvestStateRef.current[id]))
    const harvesting = new Set(harvestIds)
    harvestCandidatesRef.current = harvesting
    // Exhausted or explicitly released sources must not immediately boot again.
    const warmIds = readyUnmountedIds
      .filter(id => !prewarmSuppressedRef.current.has(id))
      .filter(id => !harvestParked(harvestStateRef.current[id]))
      .filter(id => !harvesting.has(id))
    // Give the last slot to pending baselines even when a warm shell is already resident.
    const slotBudget = harvestIds.length > 0 ? MAX_PREWARMED_REMOTE_VIEWS : warmRemaining
    return new Set(prewarmCandidates(harvestIds, warmIds, slotBudget))
  }, [
    remoteInstances,
    remoteStatus,
    mountedViews,
    activeView,
    managedRuntime,
    shellStates,
    MAX_PREWARMED_REMOTE_VIEWS,
    autoPrewarmedRef,
    harvestCandidatesRef,
    harvestStateRef,
    prewarmSuppressedRef,
  ])
  prewarmEligibleRef.current = prewarmEligible

  const drainPrewarm = useCallback(() => {
    if (prewarmInflightRef.current !== null) return
    if (!localSettledRef.current) return
    // 仅前台推进预热——隐藏期不为"用户没看"的源继续 boot 全量 UI（恢复可见补偿一轮）。
    if (!shouldRunBackgroundPhase(document.visibilityState)) return
    const now = Date.now()
    const pendingOf = (id: string): boolean => harvestPending(harvestStateRef.current[id])
    const dueOf = (id: string): boolean => harvestRetryDue(harvestStateRef.current[id], now)
    // 选取顺序：退避已满的收割候选优先，其次温壳；退避中的收割候选跳过而不挡后面。
    const next = pickPrewarmTarget(prewarmQueueRef.current, prewarmEligibleRef.current, pendingOf, dueOf)
    if (next === undefined) return
    // 这次选取来自 hover 意图 ⇒ 记一次意图 boot：重排不计费，计费只影响后续意图准入。
    if (intentPriorityRef.current.delete(next)) {
      intentBudgetRef.current = intentPrewarmSpent(intentBudgetRef.current, next, now)
    }
    prewarmQueueRef.current = prewarmQueueRef.current.filter(id => id !== next)
    // 这次挂载是否为收割挂载：未满足基线的源都是（提交推送/boot 失败/用户点开
    // 三条路径据此分流）。
    if (pendingOf(next)) {
      harvestIntentRef.current.add(next)
      harvestStateRef.current[next] = harvestAttemptStarted(harvestStateRef.current[next], now)
    }
    prewarmInflightRef.current = next
    autoPrewarmedRef.current.add(next)
    recordPrewarm('attempt', next)
    setMountedViews(prev => (prev.includes(next) ? prev : [...prev, next]))
  }, [
    autoPrewarmedRef,
    harvestIntentRef,
    harvestStateRef,
    intentBudgetRef,
    intentPriorityRef,
    localSettledRef,
    prewarmEligibleRef,
    prewarmInflightRef,
    prewarmQueueRef,
    setMountedViews,
  ])

  const handleInstanceSettled = useCallback(
    (instanceId: string) => {
      delete viewBootStartedAtRef.current[instanceId]
      if (instanceId === LOCAL_INSTANCE_ID) localSettledRef.current = true
      if (prewarmInflightRef.current === instanceId) {
        prewarmInflightRef.current = null
      }
      // 无条件 drain：任何 settle 都可能是"在途预热完成"或"本地首次 settle"的触发器。
      drainPrewarm()
    },
    [drainPrewarm, localSettledRef, prewarmInflightRef, viewBootStartedAtRef],
  )

  /** Shell 终态上报（InstanceView onStateChange）：失败覆盖层读取活动视图的 error。 */
  const handleShellState = useCallback(
    (instanceId: string, state: ShellState) => {
      // settle/boot-failed 的 perf 标记由 shell.ts 统一打点；重新进入 booting/idle 即重新计时。
      if (!state.booted && state.error === null) viewBootStartedAtRef.current[instanceId] = Date.now()
      setShellStates(prev => (prev[instanceId] === state ? prev : { ...prev, [instanceId]: state }))
      // 收割挂载 boot 失败：立即释放该壳（失败壳占后台槽，也让来源停在兜底视图）；
      // 重试由退避期满后的 drain 承担。
      if (state.error !== null && harvestIntentRef.current.has(instanceId)) {
        harvestIntentRef.current.delete(instanceId)
        reclaimViewRef.current(instanceId, 'harvest')
      }
    },
    [harvestIntentRef, reclaimViewRef, setShellStates, viewBootStartedAtRef],
  )

  // 已 settle（booted 或 error）视图集合；booting/未上报 = 未 settle。
  const settledViewIds = useMemo(() => {
    const settled = new Set<string>()
    for (const [id, state] of Object.entries(shellStates)) {
      if (isSettledShellState(state)) settled.add(id)
    }
    return settled
  }, [shellStates])

  const watchdogNeeded = harvestIntentRef.current.size > 0 || mountedViews.some(id => !settledViewIds.has(id))

  /** 把"永不 settle 的挂载"标记为失败：让失败覆盖层与重试出现。 */
  const markAbandonedShellFailed = useCallback(
    (id: string) => {
      // 重新计时：否则用户点「重试」后挂载时刻仍是原值，同一轮清扫会立刻再判超时。
      viewBootStartedAtRef.current[id] = Date.now()
      setShellStates(prev => ({
        ...prev,
        [id]: {
          instanceId: id,
          basePath: instanceBasePath(id),
          booted: false,
          booting: false,
          error: frameText(readDocumentLocale(), 'fatal.harvestTimeout', {
            seconds: String(Math.round(HARVEST_ABANDON_MS / 1000)),
          }),
          // 超时是失败态，不是降级态：自愈重挂由失败覆盖层的「重试」负责。
          degraded: null,
        },
      }))
    },
    [setShellStates, viewBootStartedAtRef],
  )

  /** Retire the view and its producers while the source remains registered. */
  const reclaimView = useCallback(
    (id: string, reason: ViewReclaimReason) => {
      if (id === LOCAL_INSTANCE_ID || !mountedViews.includes(id)) return false
      const { active, painted } = viewStore.getSnapshot()
      if (id === active || id === painted || id === pendingViewRef.current || id === settingsTargetRef.current)
        return false
      if (reason === 'abandon' && hasRegisteredInstanceShell(id)) return false
      // 收割回收时后台槽就是它自己：先释放槽位再回收，否则 prewarmInflight 守卫会挡回。
      if (reason === 'harvest' && prewarmInflightRef.current === id) {
        prewarmInflightRef.current = null
      }
      if (id === prewarmInflightRef.current) return false
      harvestIntentRef.current.delete(id)
      autoPrewarmedRef.current.delete(id)
      // 释放后禁止自动预热（否则 drainPrewarm 立刻重 boot，释放空转）；用户点开或注册表
      // 删除时清除。收割回收不写抑制键——那会把从未推送的降级源永久钉在兜底视图里。
      if (reason !== 'harvest') prewarmSuppressedRef.current.add(id)
      prewarmQueueRef.current = withoutRemovedSourceIds(prewarmQueueRef.current, new Set([id]))
      if (prewarmEligibleRef.current.has(id)) {
        const next = new Set(prewarmEligibleRef.current)
        next.delete(id)
        prewarmEligibleRef.current = next
      }
      disposeInstanceShell(id)
      // 降级自愈标记随这次挂载一起作废（容器唯一所有者：清位翻译成 retryForgotten），
      // 否则同一 ready 世代内新挂载永远不会再自动重挂（只剩手动重试）。
      forgetDegradedRetry(id)
      setMountedViews(prev => withoutRemovedSourceIds(prev, new Set([id])))
      setShellStates(prev => withoutRemovedSourceKeys(prev, new Set([id])))
      setRetryTokens(prev => withoutRemovedSourceKeys(prev, new Set([id])))
      return true
    },
    [
      mountedViews,
      forgetDegradedRetry,
      autoPrewarmedRef,
      harvestIntentRef,
      pendingViewRef,
      prewarmEligibleRef,
      prewarmInflightRef,
      prewarmQueueRef,
      prewarmSuppressedRef,
      setMountedViews,
      setRetryTokens,
      setShellStates,
      settingsTargetRef,
      viewStore,
    ],
  )

  // A veil switch can cancel startup after its exact target is displayed. Once
  // superseded or delivered, the intent has no claim on later navigation.
  useEffect(() => {
    const { active, painted } = viewStore.getSnapshot()
    for (const [id, target] of abandonedViewsRef.current) {
      if (mountedViews.includes(id) && active === target && painted !== target) continue
      abandonedViewsRef.current.delete(id)
      if (active === target && painted === target) reclaimView(id, 'abandon')
    }
  }, [activeView, paintedView, mountedViews, reclaimView, viewStore, abandonedViewsRef])

  /**
   * 条件 watchdog 的周期清扫臂（20s tick 只在 watchdogNeeded 时存在；可见性恢复补偿也直调）：
   * 只做两件事——收割截止/绝对放弃，与挂死挂载的 135s 绝对放弃。
   */
  const reclaimHiddenViews = useCallback(() => {
    if (!shouldRunBackgroundPhase(document.visibilityState)) return
    const now = Date.now()
    // 收割意图清扫：挂载后 HARVEST_DEADLINE_MS 内没有权威推送 = 本次尝试失败（释放后台槽，
    // 退避期满由 drain 重试）；壳始终不 settle 时截止臂不可达，由绝对上限（HARVEST_ABANDON_MS）
    // 回收并把源打满 attempts 停车（harvestParked）。
    for (const id of [...harvestIntentRef.current]) {
      const record = harvestStateRef.current[id]
      if (record === undefined) continue
      if (harvestDeadlinePassed(record, now) && settledViewIds.has(id)) {
        // 只在壳已 settle 后按截止值判超时：boot 预算 60s 高于截止值，settle 前
        // 只可能是排队/在途 boot。
        harvestIntentRef.current.delete(id)
        reclaimView(id, 'harvest')
        continue
      }
      if (harvestAbandoned(record, now)) {
        // 绝对上限：壳**始终**不 settle 时截止臂不可达，后台槽被 prewarmInflight
        // 永久占住；此时回收并**停用**该源（attempts 打满 → harvestParked）。
        harvestIntentRef.current.delete(id)
        harvestStateRef.current[id] = harvestParkedRecord()
        reclaimView(id, 'harvest')
      }
    }
    // 绝对放弃臂：截止臂只扫 harvestIntentRef，而用户点开/普通温壳/深链挂载的壳都不在
    // 其中——按每个挂载视图的挂载时刻独立兜底，只判仍未 settle 的挂载（被推迟的 boot
    // 还没起表，绝不判挂死）。超上限后按身份分流：活动/待开视图不可回收 → 标记失败让
    // 失败覆盖层与「重试」出现；隐藏视图按维护事实回收（收割壳不写抑制键）。
    for (const id of mountedViews) {
      if (settledViewIds.has(id)) continue
      const startedAt = viewBootStartedAtRef.current[id]
      if (startedAt === undefined || now - startedAt < HARVEST_ABANDON_MS) continue
      const wasHarvest = harvestIntentRef.current.has(id)
      if (wasHarvest) {
        harvestIntentRef.current.delete(id)
        harvestStateRef.current[id] = harvestParkedRecord()
      }
      if (prewarmInflightRef.current === id) {
        prewarmInflightRef.current = null
      }
      if (id === viewStore.getSnapshot().active || id === pendingViewRef.current) {
        // 活动/待开视图不可回收：标记为失败让失败覆盖层 + 重试出现，否则用户
        // 永久停在 boot 蒙层上（无错误、无重试）。
        markAbandonedShellFailed(id)
      } else {
        // 隐藏视图：收割壳不写抑制键（它可能仍需重试），其余按维护事实释放。
        reclaimView(id, wasHarvest ? 'harvest' : 'abandon')
      }
    }
  }, [
    mountedViews,
    reclaimView,
    settledViewIds,
    harvestIntentRef,
    harvestStateRef,
    markAbandonedShellFailed,
    pendingViewRef,
    prewarmInflightRef,
    viewBootStartedAtRef,
    viewStore,
  ])

  // 定时器/事件驱动的检查需要最新闭包：ref 镜像（同 pollAggregatesRef 纪律）。
  const reclaimHiddenViewsRef = useRef<() => void>(() => undefined)
  const drainPrewarmRef = useRef<() => void>(() => undefined)
  useEffect(() => {
    reclaimHiddenViewsRef.current = reclaimHiddenViews
    drainPrewarmRef.current = drainPrewarm
    reclaimViewRef.current = reclaimView
  })
  return {
    prewarmEligible,
    drainPrewarm,
    reclaimView,
    handleInstanceSettled,
    handleShellState,
    watchdogNeeded,
    reclaimHiddenViewsRef,
    drainPrewarmRef,
  }
}
