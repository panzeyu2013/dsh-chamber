/**
 * 按来源调度列表刷新。连接换代和快照生产者变化触发增量读取，陈旧检查与
 * 事实提示共用有界队列。用户写后读取按 mutationTag 单独提交。
 * 判定规则见 aggregate-refresh.ts 和 dsh-stream-state 的恢复阶梯。
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {
  chamberBridge,
  emptyAggregate,
  fetchInstanceSnapshot,
  getInstanceClient,
  instanceSnapshotSignature,
  isInstanceUnavailable,
  reconcilePendingSessions,
  refreshPendingArchives,
  type InstanceAggregate,
  type SessionArchiveLedger,
  type SessionEchoLedger,
} from '@dsh-chamber/dsh-chamber-client-core'
import type { SourceLedger } from '../host/source-ledger.ts'
import type { EchoStore } from '../host/echo-store.ts'
import type { FactsStore } from '../host/facts-store.ts'
import type { MountedSourcesStore } from '../host/mounted-sources-store.ts'
import {
  commitAggregateFailure,
  commitAggregatePull,
  planAggregateRefreshes,
  refreshPullStillCurrent,
  retainSessionLabels,
  isFallbackDerivedView,
  isSnapshotStale,
  repairMissingSessionRows,
  shouldDropUnverifiedRunningFacts,
  shouldRebaselineFallbackView,
  shouldRetainPushedAggregate,
  type AggregateCoverage,
  type AggregateRefreshQueue,
} from '../aggregate-refresh.ts'
import { HttpBudgetUnscheduledError } from '@dsh-chamber/dsh-chamber-client-core/http-budget'
import type { HealthResponse } from '../api.ts'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { shouldRunBackgroundPhase, startForegroundInterval } from '../background-phase.ts'
import { currentSessionFace, reconnectInstanceConnection } from '../shell.ts'
import { errorMessage } from '../status.ts'
import { partitionSourceReachability } from '../transport-source.ts'
import type { SshInstanceSpec, SshStatusProjection } from '../global.d.ts'
import { planLadder, type LadderObservation, type LadderRecord } from '@dsh-chamber/dsh-stream-state'

/** Staleness watchdog cadence, also the staleness threshold: a ready source
 *  whose last PUSHED snapshot is older is re-pulled from the authority. */
const AGGREGATE_FALLBACK_POLL_MS = 30_000
/** Bounded wave over whatever edge-triggered refresh set a poll produces. */
const AGGREGATE_POLL_CONCURRENCY = 4
/** First-screen retry: a transient snapshot failure is retried quickly (bounded), not after 30s. */
const AGGREGATE_RETRY_MS = 3_000
const AGGREGATE_RETRY_LIMIT = 5

export interface AggregateRefreshDeps {
  // values
  aggregates: Record<string, InstanceAggregate>
  health: HealthResponse | null
  remoteInstances: SshInstanceSpec[]
  remoteStatus: Record<string, SshStatusProjection>
  /** 生产者已推送过完整快照的来源集（边沿轮询 effect 的重估依赖）。 */
  snapshotSources: Record<string, true>
  /** 会话权威升级 ladder 实例（App 的模块级单一来源）。 */
  escalationLadder: Parameters<typeof planLadder>[0]
  /** 同一陈旧 MOUNTED 来源两次重连之间的最小间隔（App 模块级常量；JSX 也用）。 */
  reconnectBackoffMs: number
  // setters
  setAggregates: Dispatch<SetStateAction<Record<string, InstanceAggregate>>>
  setHostFacts: Dispatch<SetStateAction<Record<string, { dshVersion?: string } | undefined>>>
  factsStore: FactsStore
  // callbacks
  clearAggregateRetry: (sourceId: string) => void
  refreshHealth: () => Promise<void>
  sweepSessionArchive: () => void
  sweepSessionEcho: () => void
  sweepWorkspaceEcho: () => void
  updateSessionArchive: (next: SessionArchiveLedger) => void
  updateSessionEcho: (next: SessionEchoLedger) => void
  // refs
  aggregateFailuresRef: { current: Record<string, number> }
  aggregatePollSeqRef: { current: Record<string, number> }
  aggregateRefreshQueue: AggregateRefreshQueue
  aggregateRequestOwnersRef: { current: SourceOwnershipRegistry | null }
  aggregateRetryTimersRef: { current: Map<string, ReturnType<typeof setTimeout>> }
  authoritativeArchiveSetRef: { current: Record<string, readonly string[]> }
  factsAtRef: { current: Record<string, number> }
  factsPullInFlightRef: { current: Record<string, number> }
  lastReconnectAtRef: { current: Record<string, number> }
  mutationRefreshSeqRef: { current: Record<string, number> }
  readyAggregateSourcesRef: { current: Set<string> }
  echoStore: EchoStore
  snapshotAtRef: SourceLedger['snapshotAt']
  mountedSources: MountedSourcesStore
  sourceLifecyclesRef: { current: SourceOwnershipRegistry | null }
}

export interface AggregateRefresh {
  refreshAggregate: (instanceId: string, mutationTag?: number) => Promise<void>
  /** facts 行提示的有界入口：单来源入共享刷新波（队列去重 + 4 并发帽），不是裸拉取。 */
  refreshAggregateRef: { current: (sourceId: string) => void }
  pollAggregatesRef: { current: () => void }
  runStalenessWatchdogRef: { current: () => void }
  /** 会话停滞横幅（watchdog notice 闩锁）的可见集合。 */
  stalledSources: readonly string[]
  /** 用户已忽略的停滞来源。 */
  dismissedStalls: readonly string[]
  setDismissedStalls: Dispatch<SetStateAction<readonly string[]>>
  /** 事实越界、无法确认会话状态的来源。 */
  unverifiedSources: readonly string[]
  /** 唯一标记写入口（同步更新 ref；失败分支与 dismiss 剪枝共读）。 */
  setUnverified: (updater: (prev: readonly string[]) => readonly string[]) => void
  unverifiedSourcesRef: { current: readonly string[] }
  /** aggregates 的渲染期镜像（桥订阅读最新值，不因每次推送重建订阅）。 */
  watchdogAggregatesRef: { current: Record<string, InstanceAggregate> }
  /**
   * App 在 useNotifications 返回后回填的撤回入口（本 hook 先于它调用，只能走 ref）：
   * notReady 清掉该来源 runtime facts 的**同一拍**撤回修正臂边沿记忆与观测状态，对齐
   * 桥面 report === undefined 的 ctx → virtual 切换（design 06 §4.2）。
   */
  withdrawSourceRef: { current: (sourceId: string) => void }
}

export function useAggregateRefresh(deps: AggregateRefreshDeps): AggregateRefresh {
  const {
    aggregates,
    health,
    remoteInstances,
    remoteStatus,
    snapshotSources,
    escalationLadder,
    reconnectBackoffMs,
    setAggregates,
    setHostFacts,
    factsStore,
    clearAggregateRetry,
    refreshHealth,
    sweepSessionArchive,
    sweepSessionEcho,
    sweepWorkspaceEcho,
    updateSessionArchive,
    updateSessionEcho,
    aggregateFailuresRef,
    aggregatePollSeqRef,
    aggregateRefreshQueue,
    aggregateRequestOwnersRef,
    aggregateRetryTimersRef,
    authoritativeArchiveSetRef,
    factsAtRef,
    factsPullInFlightRef,
    lastReconnectAtRef,
    mutationRefreshSeqRef,
    readyAggregateSourcesRef,
    echoStore,
    snapshotAtRef,
    mountedSources,
    sourceLifecyclesRef,
  } = deps

  // A hint or dismissal in this tick must see the write before React commits.
  // Never mutate the event-side record inside a replayable state updater.
  const [unverifiedSources, setUnverifiedSources] = useState<readonly string[]>([])
  const unverifiedSourcesRef = useRef(unverifiedSources)
  const setUnverified = useCallback((update: (prev: readonly string[]) => readonly string[]): void => {
    const next = update(unverifiedSourcesRef.current)
    if (next === unverifiedSourcesRef.current) return
    unverifiedSourcesRef.current = next
    setUnverifiedSources(next)
  }, [])

  /**
   * 拉取一个实例的 workspace/session 快照（失败落 error 态，由轮询重试）。每次调用
   * 按实例取序并递增；resolve/reject 时仅当捕获的序号仍是最新才落 state——避免慢轮询
   * 覆盖拖拽提交后的即时刷新（陈旧排序）。
   */
  const refreshAggregate = useCallback(
    async (instanceId: string, mutationTag?: number, signal?: AbortSignal) => {
      const sourceOwner = sourceLifecyclesRef.current!.capture(instanceId)
      if (sourceOwner === null) return
      // 行刷新提示的 inFlight 拒绝输入：计数而不是布尔，最后一个结束才归零。
      factsPullInFlightRef.current[instanceId] = (factsPullInFlightRef.current[instanceId] ?? 0) + 1
      try {
        const startedPollSeq = (aggregatePollSeqRef.current[instanceId] ?? 0) + 1
        aggregatePollSeqRef.current[instanceId] = startedPollSeq
        if (mutationTag !== undefined) aggregateRequestOwnersRef.current!.retire([instanceId])
        const requestOwner = mutationTag === undefined ? aggregateRequestOwnersRef.current!.renew(instanceId) : null
        const stillOwnsSource = (): boolean => !signal?.aborted && sourceLifecyclesRef.current!.owns(sourceOwner)
        const stillCurrent = (): boolean =>
          stillOwnsSource() &&
          refreshPullStillCurrent({
            mutationTag,
            mutationSeq: mutationRefreshSeqRef.current[instanceId],
            pollSeq: aggregatePollSeqRef.current[instanceId] ?? 0,
            startedPollSeq,
          }) &&
          (requestOwner === null || aggregateRequestOwnersRef.current!.owns(requestOwner))
        const scheduleRetry = (): void => {
          const mutationStillCurrent =
            mutationTag === undefined
              ? stillCurrent()
              : stillOwnsSource() && mutationRefreshSeqRef.current[instanceId] === mutationTag
          if (!mutationStillCurrent) return
          const failures = aggregateFailuresRef.current[instanceId] ?? 0
          if (failures >= AGGREGATE_RETRY_LIMIT) {
            delete aggregateFailuresRef.current[instanceId]
            return
          }
          aggregateFailuresRef.current[instanceId] = failures + 1
          clearAggregateRetry(instanceId)
          const retryTimer = setTimeout(() => {
            if (aggregateRetryTimersRef.current.get(instanceId) === retryTimer) {
              aggregateRetryTimersRef.current.delete(instanceId)
            }
            // 窗口隐藏期不维持 3s 失败重试链；恢复可见由 visibilitychange 或宿主壳可见边沿的 watchdog 补偿。
            if (!shouldRunBackgroundPhase(document.visibilityState)) return
            const mayRetry =
              mutationTag === undefined
                ? stillCurrent()
                : stillOwnsSource() && mutationRefreshSeqRef.current[instanceId] === mutationTag
            if (!mayRetry) return
            // User mutations retain their separate latest-tag ordering. Ordinary
            // retries rejoin the same source queue and its page-wide cap.
            if (mutationTag === undefined) refreshAggregateRef.current(instanceId)
            else void refreshAggregate(instanceId, mutationTag)
          }, AGGREGATE_RETRY_MS)
          aggregateRetryTimersRef.current.set(instanceId, retryTimer)
        }
        try {
          const snapshot = await fetchInstanceSnapshot(getInstanceClient(instanceId), signal)
          if (!stillCurrent()) return
          delete aggregateFailuresRef.current[instanceId]
          clearAggregateRetry(instanceId)
          // 工作区回声 TTL 挂在同一条 unary 兜底链上：未挂载来源没有 push，30s 兜底是其
          // 唯一周期时钟，否则永不被权威列表覆盖的回声会一直留在投影里。
          sweepWorkspaceEcho()
          // 会话回声同理；未推送来源在列表归属到该会话时立即收敛。已推送来源刻意不做：
          // mounted merge 保留权威工作区行，用兜底合成行收敛会把行抛进未分组桶（位置跳动）。
          sweepSessionEcho()
          if (mountedSources.getSnapshot()[instanceId] !== true) {
            const reconciled = reconcilePendingSessions(
              echoStore.getSnapshot().session,
              instanceId,
              snapshot.workspaces,
              snapshot.sessions,
            )
            updateSessionEcho(reconciled)
          }
          // 归档墓碑租约挂同一条兜底时钟：只要视图还在列该会话就继续藏着；权威归档集只
          // 可能来自挂载 push，这里绝不用兜底空集收敛。顺序是契约：**先续租、再回收**——
          // 回收是全账本的，先回收会让离线来源重连后墓碑被别的来源清掉、归档行回浮。
          {
            const listed = new Set(snapshot.sessions.map(session => session.sessionId))
            const leased = refreshPendingArchives(echoStore.getSnapshot().archive, instanceId, listed, Date.now())
            updateSessionArchive(leased)
          }
          sweepSessionArchive()
          // identity-preserving：快照内容未变（兜底/手动刷新常态）则复用旧 state 对象，
          // 避免恒新对象触发全量侧边栏重渲染；错误分支仍无条件覆盖。兜底只贡献 sessions，
          // 工作区分组/归档集保持权威（否则 30s 空闲重拉会造成 archived-resurfacing）。
          setAggregates(prev => {
            const current = prev[instanceId]
            const committed = commitAggregatePull(
              current,
              snapshot,
              mountedSources.getSnapshot()[instanceId] === true,
              authoritativeArchiveSetRef.current[instanceId],
            )
            // unary 兜底行可能未带 title 投影（弱标签）：已推送来源的权威标签不得被它覆盖；
            // 未推送/已回收来源没有 producer 会来恢复，同样保留上一份已知投影事实（硬边界见规则本体）。
            const next =
              current !== undefined && current.state === 'ok'
                ? { ...committed, sessions: retainSessionLabels(current.sessions, committed.sessions) }
                : committed
            if (
              current !== undefined &&
              current.state === 'ok' &&
              instanceSnapshotSignature(current) === instanceSnapshotSignature(next)
            ) {
              return prev
            }
            return { ...prev, [instanceId]: next }
          })
          // 事实重新可验证：记水位并撤下「无法确认」呈现。
          factsAtRef.current[instanceId] = Date.now()
          setUnverified(prev => (prev.includes(instanceId) ? prev.filter(id => id !== instanceId) : prev))
          if (mutationTag === undefined && mountedSources.getSnapshot()[instanceId] === true) {
            try {
              await repairMissingSessionRows(currentSessionFace(instanceId), snapshot.sessions)
            } catch (error) {
              console.warn('[renderer] failed to refresh the mounted session list', instanceId, errorMessage(error))
            }
          }
        } catch (err) {
          if (!stillOwnsSource()) return
          // A push/newer pull supersedes an error fact: a stale failure must never replace a healthy push.
          if ((aggregatePollSeqRef.current[instanceId] ?? 0) !== startedPollSeq) {
            scheduleRetry()
            return
          }
          if (!stillCurrent()) return
          // A never-dispatched pull is page-local: keep the last aggregate and retry,
          // never write an aggregate error (design 26 §D7).
          if (err instanceof HttpBudgetUnscheduledError) {
            scheduleRetry()
            return
          }
          // 失败说明不了推送通道，置 error 只会隐藏权威推送状态（与 withdrawal 窗口同规）；
          // 未推送源维持原 error 态与快速重试。推送与 unary 同时死亡时视图静默冻结在最后
          // 推送状态，比展示劣化/空态诚实。
          const failureAggregate = commitAggregateFailure(
            mountedSources.getSnapshot()[instanceId] === true,
            errorMessage(err),
          )
          if (failureAggregate === null) {
            // 503 仍是权威"未就绪"信号：立即刷新使连接判定尽快翻转。
            if (isInstanceUnavailable(err)) void refreshHealth()
            clearAggregateRetry(instanceId)
            // 卫生：mounted 失败不走 scheduleRetry，残留失败计数一并清掉。
            delete aggregateFailuresRef.current[instanceId]
            // 保留视图有界化：读持续失败到界限后丢掉无法验证的 running 断言（只清 running
            // 位，行/分组照旧保留），并交给会话停滞横幅；下一次成功读取立即恢复。
            const retained = watchdogAggregatesRef.current[instanceId]
            if (
              retained !== undefined &&
              retained.state === 'ok' &&
              retained.sessions.some(session => session.running === true) &&
              shouldDropUnverifiedRunningFacts({
                factsAt: factsAtRef.current[instanceId],
                now: Date.now(),
              })
            ) {
              setAggregates(prev => {
                const current = prev[instanceId]
                if (current === undefined || current.state !== 'ok') return prev
                if (!current.sessions.some(session => session.running === true)) return prev
                return {
                  ...prev,
                  [instanceId]: {
                    ...current,
                    sessions: current.sessions.map(session =>
                      session.running === true ? { ...session, running: false } : session,
                    ),
                  },
                }
              })
              setUnverified(prev => (prev.includes(instanceId) ? prev : [...prev, instanceId]))
            }
            return
          }
          setAggregates(prev => ({ ...prev, [instanceId]: failureAggregate }))
          // 反代 503 = 权威"未就绪"信号：立即刷新使连接判定尽快翻转。
          if (isInstanceUnavailable(err)) void refreshHealth()
          // 首屏加速：一次瞬时失败不等到 30s 兜底轮询，限次快速重试。
          scheduleRetry()
        }
      } finally {
        // Retirement already cleared this count. A late abort must not debit a
        // replacement with the same id. An ordinary cancellation still counts down.
        if (sourceLifecyclesRef.current!.owns(sourceOwner)) {
          const remaining = (factsPullInFlightRef.current[instanceId] ?? 1) - 1
          if (remaining <= 0) delete factsPullInFlightRef.current[instanceId]
          else factsPullInFlightRef.current[instanceId] = remaining
        }
      }
    },
    [
      setUnverified,
      clearAggregateRetry,
      refreshHealth,
      sweepSessionArchive,
      sweepSessionEcho,
      sweepWorkspaceEcho,
      updateSessionArchive,
      updateSessionEcho,
      aggregateFailuresRef,
      aggregatePollSeqRef,
      aggregateRequestOwnersRef,
      aggregateRetryTimersRef,
      authoritativeArchiveSetRef,
      echoStore,
      factsAtRef,
      factsPullInFlightRef,
      mountedSources,
      mutationRefreshSeqRef,
      setAggregates,
      sourceLifecyclesRef,
    ],
  )
  /** 见 {@link AggregateRefresh.withdrawSourceRef}：App 在 useNotifications 之后回填。 */
  const withdrawSourceRef = useRef<(sourceId: string) => void>(() => {})
  const aggregateWaveFailuresRef = useRef(0)
  const runBoundedAggregateWave = useCallback(
    (sourceIds: string[]) => {
      const targets = sourceIds.filter(id => readyAggregateSourcesRef.current.has(id))
      if (targets.length === 0) return
      aggregateRefreshQueue.enqueue(targets)
      void aggregateRefreshQueue.drain(
        AGGREGATE_POLL_CONCURRENCY,
        (sourceId, signal) => refreshAggregate(sourceId, undefined, signal),
        (sourceId, error) => {
          const count = ++aggregateWaveFailuresRef.current
          console.warn(`[renderer] aggregate pull rejected; item dropped without requeue (${count}):`, sourceId, error)
        },
      )
    },
    [aggregateRefreshQueue, readyAggregateSourcesRef, refreshAggregate],
  )
  // A route change or teardown retires both ordinary reads and post-write
  // refreshes. Late failures cannot recreate a retry after cleanup.
  const retireReads = useCallback(
    (ids: readonly string[]) => {
      aggregateRequestOwnersRef.current!.retire(ids)
      for (const id of ids) {
        aggregatePollSeqRef.current[id] = (aggregatePollSeqRef.current[id] ?? 0) + 1
        mutationRefreshSeqRef.current[id] = (mutationRefreshSeqRef.current[id] ?? 0) + 1
        clearAggregateRetry(id)
        delete aggregateFailuresRef.current[id]
      }
      aggregateRefreshQueue.delete(ids)
    },
    [
      aggregateRefreshQueue,
      clearAggregateRetry,
      aggregateFailuresRef,
      aggregatePollSeqRef,
      aggregateRequestOwnersRef,
      mutationRefreshSeqRef,
    ],
  )
  const coverage = useRef<AggregateCoverage | undefined>(undefined)
  useEffect(
    () => () => {
      const ids = new Set([
        ...readyAggregateSourcesRef.current,
        ...Object.keys(mutationRefreshSeqRef.current),
        ...aggregateRetryTimersRef.current.keys(),
      ])
      coverage.current = undefined
      readyAggregateSourcesRef.current = new Set()
      retireReads([...ids])
    },
    [retireReads, readyAggregateSourcesRef, aggregateRetryTimersRef, mutationRefreshSeqRef],
  )
  // Facts hints share the same queue and connection limit.
  const refreshAggregateRef = useRef<(sourceId: string) => void>(() => {})
  refreshAggregateRef.current = (sourceId: string): void => {
    runBoundedAggregateWave([sourceId])
  }

  // Link-down parks reads while keeping the last rows. Only notReady resets facts.
  const pollAggregates = useCallback(() => {
    const { ready, notReady } = partitionSourceReachability(health, remoteStatus, remoteInstances)
    const current = { producers: mountedSources.getSnapshot(), status: remoteStatus, localPort: health?.dsh?.port }
    const refreshPlan = planAggregateRefreshes(ready, readyAggregateSourcesRef.current, coverage.current, current)
    // Commit the observed generation synchronously: an overlapping callback must not mint duplicate pulls.
    coverage.current = current
    readyAggregateSourcesRef.current = refreshPlan.nextReady
    retireReads(refreshPlan.retireReads)
    runBoundedAggregateWave(refreshPlan.refreshSourceIds)
    if (notReady.length > 0) {
      setAggregates(prev => {
        let changed = false
        const next = { ...prev }
        for (const id of notReady) {
          const current = next[id]
          if (current === undefined) {
            next[id] = emptyAggregate('not-connected')
            changed = true
          } else if (
            current.state !== 'not-connected' &&
            // 本就以 connected 为门，保留它让重连后的 ready-edge 拉取走 sessions-only
            // merge；未推送/未挂载来源照旧落 not-connected。
            !shouldRetainPushedAggregate(mountedSources.getSnapshot()[id] === true, current)
          ) {
            next[id] = emptyAggregate('not-connected')
            changed = true
          }
        }
        return changed ? next : prev
      })
      // 断连即清该来源的运行时事实（generation 级事实随断连失效）
      const runtimeBefore = factsStore.getSnapshot().runtime
      const retired = notReady.filter(id => runtimeBefore[id] !== undefined)
      factsStore.setRuntime(prev => {
        let changed = false
        const next = { ...prev }
        for (const id of notReady) {
          if (next[id] !== undefined) {
            delete next[id]
            changed = true
          }
        }
        return changed ? next : prev
      })
      // 同一拍撤回（W13）：runtime facts 的删除就是 §4.2 的 ctx → virtual 切换，不撤回
      // 修正臂会把旧壳边沿记忆当虚拟证据。只对真的删掉 runtime facts 的来源调用（没有
      // facts 可清的来源无切换，撤回只会多一次不必要的落盘）。
      for (const id of retired) withdrawSourceRef.current(id)
      // Host facts are generation-scoped too: a disconnected source keeps no version from the old generation.
      setHostFacts(prev => {
        let changed = false
        const next = { ...prev }
        for (const id of notReady) {
          if (next[id] !== undefined) {
            delete next[id]
            changed = true
          }
        }
        return changed ? next : prev
      })
    }
  }, [
    health,
    remoteStatus,
    remoteInstances,
    retireReads,
    runBoundedAggregateWave,
    factsStore,
    mountedSources,
    readyAggregateSourcesRef,
    setAggregates,
    setHostFacts,
  ])

  const pollAggregatesRef = useRef<() => void>(() => undefined)
  useEffect(() => {
    pollAggregatesRef.current = pollAggregates
  })

  // 连接事实或快照生产者变化即重估聚合，避免错误行残留到下一个轮询周期。
  useEffect(() => {
    pollAggregatesRef.current()
  }, [health, remoteStatus, remoteInstances, snapshotSources])

  // Pushes must not reset the watchdog cadence. Read the latest aggregate on each tick.
  const watchdogAggregatesRef = useRef(aggregates)
  watchdogAggregatesRef.current = aggregates
  const escalationRecordsRef = useRef<Record<string, LadderRecord>>({})
  /** 已亮 notice 的来源 → 亮灯时的 progressStamp（健康进展即撤下）。 */
  const noticeProgressRef = useRef<Record<string, number>>({})
  const [stalledSources, setStalledSources] = useState<readonly string[]>([])
  // 用户已「忽略」的停滞来源：同一停滞时段不再重复提示，来源恢复（离开
  // stalled）时自动解除忽略。
  const [dismissedStalls, setDismissedStalls] = useState<readonly string[]>([])
  // Push silence only requests a read. Connection replacement needs separate evidence.
  const runStalenessWatchdogNow = useCallback(() => {
    const now = Date.now()
    const ready = partitionSourceReachability(health, remoteStatus, remoteInstances).ready
    const staleIds = ready.filter(id => isSnapshotStale(snapshotAtRef.current[id], now, AGGREGATE_FALLBACK_POLL_MS))
    if (staleIds.length > 0) runBoundedAggregateWave(staleIds)
    const reconnectedThisTick = new Set<string>()
    for (const id of ready) {
      if (id === LOCAL_INSTANCE_ID) continue
      if (
        !shouldRebaselineFallbackView({
          mounted: mountedSources.getSnapshot()[id] === true,
          fallbackView: isFallbackDerivedView(watchdogAggregatesRef.current[id]),
          lastReconnectAt: lastReconnectAtRef.current[id],
          now,
          reconnectBackoffMs,
        })
      )
        continue
      if (reconnectInstanceConnection(id, 'fallback')) {
        lastReconnectAtRef.current[id] = now
        reconnectedThisTick.add(id)
      }
    }
    // 会话事实单一权威：producer 执行端持有 reducer 与 probe cadence，这里只给它一个
    // 30s tick，并在**拿不到权威结论**的 stuck 证据上跑升级 ladder（reconnect → notice）。
    // 绝不按静默时长升级：合法静默与真卡死在本层不可区分，误升级会重放全部 baseline。
    const escalationObservations: Record<string, LadderObservation | undefined> = {}
    for (const id of ready) {
      const report = factsStore.getSnapshot().runtime[id]
      const sessions = report?.sessions ?? {}
      const sticky = Object.values(sessions).some(facts => facts?.running === true)
      if (sticky) chamberBridge.requestSessionListRefresh(id)
      const authority = report?.sessionAuthority
      escalationObservations[id] = {
        sticky,
        symptomSinceMs: authority?.runningSince ?? now,
        progressStamp: authority?.progressStamp ?? 0,
        stuckEvidence: authority?.stuckSince !== undefined,
        // 共享重连账本：挡住时不派遣，也不消耗 ladder 配额。
        escalationBlocked:
          reconnectedThisTick.has(id) ||
          (lastReconnectAtRef.current[id] !== undefined && now - lastReconnectAtRef.current[id] < reconnectBackoffMs),
      }
    }
    const escalationPlan = planLadder(escalationLadder, escalationRecordsRef.current, escalationObservations, now)
    escalationRecordsRef.current = escalationPlan.records
    for (const action of escalationPlan.actions) {
      // watchdog 绝不向 App 抛错；动作次数由 ladder 自身的冷却/配额封顶，日志有界。
      try {
        if (action.tier === 'reconnect') {
          // 与既有臂共用同一份 per-source 账本：同一 tick（或跨 tick）已重连过的不再重连。
          if (reconnectedThisTick.has(action.sourceId)) continue
          const lastReconnectAt = lastReconnectAtRef.current[action.sourceId]
          if (lastReconnectAt !== undefined && now - lastReconnectAt < reconnectBackoffMs) {
            console.warn(
              `[renderer] session-authority: ${action.sourceId} was reconnected ${String(Math.round((now - lastReconnectAt) / 1000))}s ago; deferring`,
            )
            continue
          }
          console.warn(`[renderer] session-authority: reconciler stuck for ${action.sourceId}; reconnecting`)
          if (reconnectInstanceConnection(action.sourceId, 'authority')) {
            lastReconnectAtRef.current = { ...lastReconnectAtRef.current, [action.sourceId]: now }
            reconnectedThisTick.add(action.sourceId)
          }
        } else if (action.tier === 'notice') {
          // notice 是闩锁：记下亮灯时的 progressStamp，健康进展或症状消失才撤下。
          noticeProgressRef.current = {
            ...noticeProgressRef.current,
            [action.sourceId]: escalationObservations[action.sourceId]?.progressStamp ?? 0,
          }
        }
      } catch (error) {
        console.error('[renderer] session-authority escalation failed:', error)
      }
    }
    const stalledNow: string[] = []
    for (const [id, stamp] of Object.entries(noticeProgressRef.current)) {
      const observation = escalationObservations[id]
      const stillStalled = observation?.sticky === true && (observation.progressStamp ?? 0) <= stamp
      if (stillStalled) stalledNow.push(id)
      else delete noticeProgressRef.current[id]
    }
    setStalledSources(prev =>
      prev.length === stalledNow.length && prev.every((id, index) => id === stalledNow[index]) ? prev : [...stalledNow],
    )
    setDismissedStalls(prev => {
      // 只在「既未停滞、也未被判无法验证」时解除忽略：只看 stalledNow 会把
      // 「无法确认」来源的忽略立刻剪掉 ⇒ 横幅反复重现。
      const next = prev.filter(id => stalledNow.includes(id) || unverifiedSourcesRef.current.includes(id))
      return next.length === prev.length ? prev : next
    })
  }, [
    health,
    remoteStatus,
    remoteInstances,
    runBoundedAggregateWave,
    escalationLadder,
    factsStore,
    lastReconnectAtRef,
    mountedSources,
    reconnectBackoffMs,
    snapshotAtRef,
  ])
  const runStalenessWatchdogRef = useRef<() => void>(() => undefined)
  useEffect(() => {
    runStalenessWatchdogRef.current = runStalenessWatchdogNow
  })

  // Cadence + 文档可见性门控：窗口隐藏（最小化/托盘）期跳过周期 unary 拉取与
  // reconnect 臂；恢复可见立即补偿一轮。回收但仍 ready 的源靠可见期的 30s 兜底检测任务完成。
  useEffect(() => {
    return startForegroundInterval(() => runStalenessWatchdogRef.current(), AGGREGATE_FALLBACK_POLL_MS)
  }, [])

  return {
    refreshAggregate,
    refreshAggregateRef,
    pollAggregatesRef,
    runStalenessWatchdogRef,
    stalledSources,
    dismissedStalls,
    setDismissedStalls,
    unverifiedSources,
    setUnverified,
    unverifiedSourcesRef,
    watchdogAggregatesRef,
    withdrawSourceRef,
  }
}
