/**
 * 桥订阅簇：chamberBridge 全部入站订阅与深链（已读 / 预热 / 打开会话 / 激活来源 /
 * 设置面板目标 / VS Code 深链 / 刷新 / 工作区·会话·归档回声 / 挂载快照 / 插件诊断 /
 * dshVersion / 运行时上报）。判定与账本都在既有纯模块；本 hook 只做装配与订阅生命周期，
 * 依赖面显式类型化（无 any）。
 */
import { bindDeliveryReadiness } from '../delivery-readiness.ts'
import type { SourceLedger } from '../host/source-ledger.ts'
import { useCallback, useEffect, type Dispatch, type SetStateAction } from 'react'
import type { SetLedgerView } from '@dsh-chamber/dsh-stream-state'
import { planSessionListRefresh, retainSessionLabels, shouldRequestSessionListRefresh } from '../aggregate-refresh.ts'
import {
  harvestPending,
  harvestSatisfied,
  shouldReclaimHarvestedShell,
  type HarvestRecord,
} from '../baseline-harvest.ts'
import {
  deliveryMatchesCurrentSource,
  routeDeepLinkActivation,
  SourceOwnershipRegistry,
  type RendererDeliveryCoordinates,
} from '../deep-link-activation.ts'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { sourceIdForRawInstance } from '../transport-source.ts'
import {
  applyObservationBatch,
  completionIdentity,
  factsChannelOf,
  observeSource,
  type SourceObservationState,
} from '../completion-observation.ts'
import { notificationRunId } from '../notification-identity.ts'
import { notificationLedger } from '../notification-ledger.ts'
import { attachSessionTodoMenu } from '../session-todo-menu.ts'
import type { NotificationTitleId } from '../notification-projection.ts'
import { completionAlreadySettled, type CompleteLedger } from '../complete-ledger.ts'
import type { FactsStepGuard } from '../facts-health.ts'
import type { WithdrawScope } from './use-notifications.ts'
import {
  chamberBridge,
  instanceSnapshotSignature,
  intentPrewarmAllowed,
  prioritizePrewarmSource,
  reconcilePendingArchives,
  reconcilePendingPlacements,
  reconcilePendingRemovals,
  reconcilePendingSessions,
  reconcilePendingWorkspaces,
  recordPendingArchive,
  recordPendingSession,
  onSessionRestored,
  onClientGraphResyncRequest,
  recordPendingWorkspace,
  recordPendingWorkspaceRemoval,
  recordWorkspacePlacement,
  removePendingArchive,
  removePendingPlacement,
  removePendingSession,
  removePendingWorkspace,
  removePendingWorkspaceRemoval,
  removeUnclaimedPlacements,
  renamePendingWorkspace,
  runtimeReportSignature,
  sweepPendingArchives,
  sweepPendingPlacements,
  sweepPendingRemovals,
  sweepPendingSessions,
  sweepPendingWorkspaces,
  voidPendingSessionPlacement,
  type InstanceAggregate,
  type InstanceRuntimeReport,
  type IntentPrewarmBudget,
  type PluginGraphDiagnostic,
  type SessionArchiveLedger,
  type SessionEchoLedger,
  type WorkspaceEchoLedger,
  type WorkspacePlacementLedger,
  type WorkspaceRemovalLedger,
} from '@dsh-chamber/dsh-chamber-client-core'
import { sessionCreateStarted } from '@dsh-chamber/dsh-chamber-client-core/session-mutations'
import { bootTransportOf, prepareSessionCreateGraph, resyncInstanceClientGraph } from '../shell.ts'
import type { EchoStore } from '../host/echo-store.ts'
import type { FactsStore } from '../host/facts-store.ts'
import type { MountedSourcesStore } from '../host/mounted-sources-store.ts'
import type { RemotesStore } from '../host/remotes-store.ts'

/** 会话列表刷新合并窗（唯一消费者在本 hook）。 */
const SESSION_LIST_REFRESH_COALESCE_MS = 5_000

// The two producers commit immutable objects. Cache only content (reportedAt
// is a liveness stamp) and allow a retired generation to be garbage collected.
function committedSignatures<T extends object>(compute: (value: T) => string) {
  const cache = new WeakMap<T, string>()
  const read = (value: T): string => {
    const remembered = cache.get(value)
    if (remembered !== undefined) return remembered
    const signature = compute(value)
    cache.set(value, signature)
    return signature
  }
  return { read, cache }
}

const { read: reportSignatureOf, cache: committedReportSignatures } =
  committedSignatures<InstanceRuntimeReport>(runtimeReportSignature)
const { read: snapshotSignatureOf, cache: committedSnapshotSignatures } = committedSignatures(instanceSnapshotSignature)

/**
 * 桌面桥面探测判定（App 的 500ms 探测 effect 维护，见 App.tsx 的 `bridgeVerdict`）：
 * - `'pending'`：探测中——`window.dshChamber` 由桌面 preload 经异步 IPC 后
 *   expose，首帧必然缺席，迟到窗口内无法区分「无桥」与「桥未就绪」；
 * - `'present'`：`desktopSsh` 已 expose，存在远程来源，权威 roster 是异步事实；
 * - `'absent'`：探测预算耗尽仍无 `desktopSsh` = 无桥形态（浏览器/dev 直开、
 *   无桌面 preload）。该形态 `remoteInstances` 恒为 `[]`、`servers` 只含 local，
 *   live={local} 本身就是完整权威集合。
 */
export type DesktopBridgeVerdict = 'pending' | 'present' | 'absent'

/**
 * Durable（落盘）通知账本的剪枝门控。
 *
 * App 首帧**同步**从 localStorage 载入 notifiedRuns/pending/outcomes
 * （notification-store → complete-ledger），而权威远端 roster 是异步事实：
 * 桥要等 `window.dshChamber` 暴露（500ms 探测），`instances_get` 还要一次 IPC
 * 往返，期间 `remoteInstances` 仍是 `[]`、`servers` 只含 local。若此时按
 * live={local} 剪枝，四类 durable 表里属于远端来源的键会被当成退役来源写盘删除
 * ——notifiedRuns/pending/outcomes 全部不可恢复（这正是 F6 回归的写盘
 * 丢失；页内水位 notified 不落盘，不在载荷内）。因此四类 durable 剪枝统一由本谓词放行：
 * - 有桥（`'present'`）：只有权威 roster 结算（`remoteRosterSettledRef`：refreshRemotes 成功结算后置位，见 App.tsx）
 *   后 live 才完整；结算那一拍的 `remoteRosterSettled` state 变化使剪枝 effect
 *   重跑，届时再按权威 live 收敛。
 * - 无桥（`'absent'`）：没有远程来源，live={local} 安全，**视同已结算**放行；
 *   否则门恒关，旧 durable 键（磁盘每来源 ≤500，非无限增长）永不收敛。
 * - 探测中（`'pending'`）与有桥未结算同路：未知 ⇒ 关门。缺省参数等价
 *   `'present'`（保持旧行为：假定有桥，只看结算位）。
 * - 注册表降级（`registryDegraded`，F13）：持久化注册表加载失败（损坏保留为
 *   `*.corrupt` 后空启动；或 live 文件缺失而 `.corrupt` 副本仍在）时，
 *   `instances_get` 的空/缺行 roster 不是权威——文件内容未知，live 不完整。
 *   此时**任何剪枝都不得放行**（含无桥形态的防御性组合），否则远端 durable
 *   键会被当退役来源写盘删除；健康位恢复（saveInstances 重建注册表）后由
 *   refreshRemotes 正常结算再收敛。
 * - roster 行级丢弃（`rosterIncomplete`，V5-A）：JSON 数组解析成功但
 *   transport-manager 丢弃了条目（provider validateSpec 拒绝／重复 id；典型
 *   触发面是「新写旧读」的字段漂移）时，磁盘有内容而 roster 只是子集——合法
 *   行仍安装（连接可见），但**任何剪枝同样不得放行**（与 degraded 同档否决，
 *   含无桥形态与陈旧结算位的防御性组合），否则被丢弃来源的 durable 键会被当
 *   退役来源删除；一次无丢弃的成功 load 或 authoritative 保存恢复完整后，
 *   下一拍 `rosterIncomplete=false` 重跑本 effect 正常收敛。
 * 易失轨（prevRunning / 观测状态 / 水位记账）不在此门内。
 *
 * 纯谓词、无副作用，便于存储假实现回归直测。
 */
export function durableUnreadPruneAllowed(
  remoteRosterSettled: boolean,
  bridgeVerdict: DesktopBridgeVerdict = 'present',
  registryDegraded = false,
  rosterIncomplete = false,
): boolean {
  // 注册表降级/roster 不完整 ⇒ 空/缺行 roster 不是权威，任何情况下都不放行
  // （两档优先于结算位：结算只可能来自完整 roster，同真属防御性组合，按未知
  // 处理）。两档保持可区分：诊断文案与来源各自单源（见下方两个纯函数）。
  if (registryDegraded === true) return false
  if (rosterIncomplete === true) return false
  // 已结算 ⇒ live 必然完整，无论桥面判定为何（结算本身就是桥存在的证据）。
  if (remoteRosterSettled === true) return true
  // 未结算：只有确认无桥才能按 live={local} 收敛；'present'/'pending' 都关门。
  return bridgeVerdict === 'absent'
}

/**
 * V5-A（行级丢弃）：loadInstances() 解析出合法数组但丢弃了条目/重复 id 时，roster 是磁盘内容的子集——
 * refreshRemotes 只走 partial 提交：合法行照常可见（新来源 id 安装并激活，已确认行与身份保留），
 * 但不结算、不退役、不缩 live；durable 剪枝门由 `rosterIncomplete` 维度关死。诊断单源，供 roster
 * 提交 hook 的 warn-once 使用，与 `registryDegraded`、health-unavailable 三角可区分。
 * @param droppedCount 本次 load 丢弃（含重复 id）的条目数。
 */
export function rosterIncompleteDiagnostic(droppedCount: number): string {
  return `roster incomplete: ${droppedCount} persisted instance row(s) were dropped as invalid or duplicate`
}

/**
 * F16/A4（health 探针不可用）：注册表健康位是权威 roster 的门。旧桥/旧 Swift
 * shim 没有 `desktopSsh.instances_health` 方法，或探针 invoke 抛错（IPC/sidecar
 * 未就绪、进程退出）时，**不得**把「读不到健康位」折叠成「健康」：
 * refreshRemotes 保持 fail-closed（不安装 roster、不置结算位、不触发 durable
 * 剪枝），并按下述诊断单源 warn-once——与「注册表降级」和「无桥」三角可区分。
 * 纯函数：实现与 wiring 测试读同一文案，不复制字面量。
 */
export type HealthProbeUnavailableKind = 'missing-method' | 'invoke-failed'

export function healthProbeUnavailableDiagnostic(kind: HealthProbeUnavailableKind): string {
  return kind === 'missing-method'
    ? 'health unavailable: desktopSsh.instances_health is not exposed by this bridge'
    : 'health unavailable: desktopSsh.instances_health() rejected'
}

/** 深链归一化交付（与 App 的 `DeepLinkDelivery` 同形；结构兼容由调用点 tsc 保证）。 */
export type DeepLinkDelivery = RendererDeliveryCoordinates & {
  rawInstanceId: string
  sourceId: string | null
  sourceFingerprint: string
}

/** 通知组装请求（唯一组装点入参；与 App 的 `SessionNotificationRequest` 同形）。 */
export interface BridgeNotificationRequest {
  sourceId: string
  sourceFingerprint: string
  sessionId: string
  kind: 'complete' | 'ask' | 'request'
  watermark?: number
  /** 标题身份（目标标题一次性；缺省 = 会话已完成）。 */
  title?: NotificationTitleId
  /** 收敛器 ¤origin¤ 诊断。 */
  origin?: string
  /** pending 存续毫秒诊断。 */
  pendingAge?: number
}

export interface BridgeSubscriptionsDeps {
  // 回调（App 侧既有实现）
  acknowledgeDeepLink: (delivery: RendererDeliveryCoordinates) => Promise<void>
  emitSessionNotification: (request: BridgeNotificationRequest) => boolean
  openSession: (instanceId: string, sessionId: string, fromSidebar?: boolean) => Promise<unknown>
  /** 完成点步进（官方位 ∪ 修正臂的唯一入口，见 client-core completion-arm.ts）。 */
  stepCompletionArmFor: (sourceId: string) => void
  /**
   * 来源撤回（facts 源退役 / 观察者换代 / 桥面 report=undefined）：清 running 边沿记忆、
   * 观测状态与账本易失轨；臂冻结不误清。与 use-session-facts-lifecycle 用同一实体
   * （use-notifications 的 withdrawSource），桥面不得再内联复制五连。
   */
  withdrawSource: (sourceId: string, scope?: WithdrawScope) => void
  /** 步骤级 never-throw 包装（hook 的唯一失败面）：runtime 上报的 body 同环同 loud 纪律。 */
  guardStep: FactsStepGuard
  refreshAggregate: (instanceId: string, mutationTag?: number) => Promise<unknown>
  reportDeepLinkAckFailure: (delivery: RendererDeliveryCoordinates, error: unknown) => void
  selectView: (viewId: string) => boolean
  updatePlacement: (next: WorkspacePlacementLedger) => void
  updateRemoval: (next: WorkspaceRemovalLedger) => void
  updateSessionArchive: (next: SessionArchiveLedger) => void
  updateSessionEcho: (next: SessionEchoLedger) => void
  updateWorkspaceEcho: (next: WorkspaceEchoLedger) => void
  // refs
  aggregatePollSeqRef: { current: Record<string, number> }
  aggregateRequestOwnersRef: { current: SourceOwnershipRegistry | null }
  authoritativeArchiveSetRef: { current: Record<string, readonly string[]> }
  autoPrewarmedRef: { current: SetLedgerView }
  completeLedgerRef: { current: CompleteLedger }
  drainPrewarmRef: { current: () => void }
  factsAtRef: { current: Record<string, number> }
  harvestCandidatesRef: { current: Set<string> }
  harvestIntentRef: { current: Set<string> }
  harvestStateRef: { current: Record<string, HarvestRecord> }
  intentBudgetRef: { current: IntentPrewarmBudget }
  intentPriorityRef: { current: Set<string> }
  liveServerIdsRef: { current: Set<string> }
  mutationRefreshSeqRef: { current: Record<string, number> }
  pendingDeepLinkDeliveryRef: { current: DeepLinkDelivery | null }
  /** 完成观测状态（v5 §3.2；与 App 的 facts 轨共用同一份 Map）。 */
  completionObservationRef: { current: Map<string, SourceObservationState> }
  /** reconcile 批次的落盘出口（immediate ⇒ 立即 flushUnread）；同步壳行镜像就是 factsStore。 */
  persistCompletionLedger: (immediate: boolean) => void
  /** 页代 token 与判定（§3.5；identity 与 reconcile 的 boot 都读它）。 */
  bootToken: string
  bootVerdict: 'same' | 'fresh'
  prewarmEligibleRef: { current: Set<string> }
  prewarmQueueRef: { current: string[] }
  prewarmSuppressedRef: { current: SetLedgerView }
  readyAggregateSourcesRef: { current: Set<string> }
  reclaimViewRef: { current: (id: string, reason: 'harvest') => void }
  remotesStore: RemotesStore
  isRosterSettled: () => boolean
  echoStore: EchoStore
  factsStore: FactsStore
  sessionListRefreshAtRef: { current: Record<string, number> }
  sessionListRefreshPendingRef: { current: Record<string, string[]> }
  settingsTargetRef: { current: string | undefined }
  snapshotAtRef: SourceLedger['snapshotAt']
  mountedSources: MountedSourcesStore
  sourceLifecyclesRef: { current: SourceOwnershipRegistry | null }
  watchdogAggregatesRef: { current: Record<string, InstanceAggregate> }
  // state setters
  setAggregates: Dispatch<SetStateAction<Record<string, InstanceAggregate>>>
  setHostFacts: Dispatch<SetStateAction<Record<string, { dshVersion?: string } | undefined>>>
  setMountedViews: Dispatch<SetStateAction<string[]>>
  setPluginDiagnostics: Dispatch<SetStateAction<Record<string, PluginGraphDiagnostic | undefined>>>
  setUnverified: (updater: (prev: readonly string[]) => readonly string[]) => void
  // 值 / 常量
  sshBridgeReady: boolean
}

export function useBridgeSubscriptions(deps: BridgeSubscriptionsDeps): void {
  const {
    acknowledgeDeepLink,
    emitSessionNotification,
    openSession,
    stepCompletionArmFor,
    withdrawSource,
    guardStep,
    refreshAggregate,
    reportDeepLinkAckFailure,
    selectView,
    updatePlacement,
    updateRemoval,
    updateSessionArchive,
    updateSessionEcho,
    updateWorkspaceEcho,
    aggregatePollSeqRef,
    aggregateRequestOwnersRef,
    authoritativeArchiveSetRef,
    autoPrewarmedRef,
    completeLedgerRef,
    drainPrewarmRef,
    factsAtRef,
    harvestCandidatesRef,
    harvestIntentRef,
    harvestStateRef,
    intentBudgetRef,
    intentPriorityRef,
    liveServerIdsRef,
    mutationRefreshSeqRef,
    pendingDeepLinkDeliveryRef,
    prewarmEligibleRef,
    prewarmQueueRef,
    prewarmSuppressedRef,
    readyAggregateSourcesRef,
    reclaimViewRef,
    remotesStore,
    isRosterSettled,
    echoStore,
    factsStore,
    sessionListRefreshAtRef,
    sessionListRefreshPendingRef,
    settingsTargetRef,
    snapshotAtRef,
    mountedSources,
    sourceLifecyclesRef,
    watchdogAggregatesRef,
    setAggregates,
    setHostFacts,
    setMountedViews,
    setPluginDiagnostics,
    setUnverified,
    completionObservationRef,
    persistCompletionLedger,
    bootToken,
    bootVerdict,
    sshBridgeReady,
  } = deps

  // Hover 只给已符合条件的后台预热对象重新排序。
  useEffect(() => {
    const unsubscribe = chamberBridge.onIntentPrewarm(({ sourceId }) => {
      if (!prewarmEligibleRef.current.has(sourceId)) return
      const now = Date.now()
      if (!intentPrewarmAllowed(intentBudgetRef.current, sourceId, now)) return
      intentPriorityRef.current.add(sourceId)
      prewarmQueueRef.current = prioritizePrewarmSource(prewarmQueueRef.current, sourceId, prewarmEligibleRef.current)
      drainPrewarmRef.current()
    })
    return unsubscribe
  }, [drainPrewarmRef, intentBudgetRef, intentPriorityRef, prewarmEligibleRef, prewarmQueueRef])

  useEffect(
    () =>
      sessionCreateStarted.subscribe(sourceId => {
        if (!readyAggregateSourcesRef.current.has(sourceId)) return
        const owners = sourceLifecyclesRef.current!
        const owner = owners.capture(sourceId)
        if (owner === null) return
        prepareSessionCreateGraph(
          sourceId,
          owner.fingerprint,
          () => owners.owns(owner) && readyAggregateSourcesRef.current.has(sourceId),
        )
      }),
    [readyAggregateSourcesRef, sourceLifecyclesRef],
  )

  // The request owner reports the outcome while it can still check navigation ownership.
  useEffect(
    () =>
      chamberBridge.onOpenSession(({ sourceId, sessionId }) => {
        void openSession(sourceId, sessionId, true).catch(error => {
          console.error(`[renderer] openSession failed (${sourceId}/${sessionId}):`, error)
        })
      }),
    [openSession],
  )
  useEffect(
    () => attachSessionTodoMenu(sshBridgeReady, () => sourceLifecyclesRef.current),
    [sshBridgeReady, sourceLifecyclesRef],
  )

  /** 侧边栏插件点击来源头部的激活请求：切换到该来源 shell（未挂载先挂载，N-ctx）。 */
  useEffect(() => {
    return chamberBridge.onActivateSource(sourceId => {
      selectView(sourceId)
    })
  }, [selectView])

  /** Mount the settings target without changing the visible source. */
  useEffect(() => {
    return chamberBridge.onSettingsTarget(sourceId => {
      settingsTargetRef.current = sourceId
      if (sourceId === undefined) return
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      // 设置面板显式使用该来源，接管可能在途的基线预热。
      prewarmSuppressedRef.current.delete(sourceId)
      autoPrewarmedRef.current.delete(sourceId)
      if (harvestIntentRef.current.delete(sourceId)) {
        harvestStateRef.current[sourceId] = harvestSatisfied(harvestStateRef.current[sourceId])
      }
      setMountedViews(prev => (prev.includes(sourceId) ? prev : [...prev, sourceId]))
    })
  }, [
    autoPrewarmedRef,
    harvestIntentRef,
    harvestStateRef,
    liveServerIdsRef,
    prewarmSuppressedRef,
    setMountedViews,
    settingsTargetRef,
  ])

  /** VS Code OS 深链（hold/replay）：先注册监听再 ready() 放行主进程 drain；raw id
   *  经当前权威 kind roster 解析，远程来源在 roster settle 前进入单槽 pending，
   *  local 立即可激活。sshBridgeReady 即 deepLink 可用。 */
  useEffect(() => {
    if (!sshBridgeReady) return
    const deepLink = window.dshChamber?.deepLink
    if (deepLink === undefined) return
    const unsubscribe = deepLink.onIntent(intent => {
      if (
        typeof intent.instanceId !== 'string' ||
        typeof intent.sourceFingerprint !== 'string' ||
        !Number.isSafeInteger(intent.deliveryId) ||
        intent.deliveryId < 1 ||
        !Number.isSafeInteger(intent.attempt) ||
        intent.attempt < 1
      ) {
        console.error('[renderer] ignored malformed deep-link activation intent')
        return
      }
      const sourceId =
        intent.instanceId === 'local'
          ? LOCAL_INSTANCE_ID
          : isRosterSettled()
            ? sourceIdForRawInstance(intent.instanceId, remotesStore.getSnapshot().instances)
            : null
      if (intent.instanceId !== 'local' && isRosterSettled() && sourceId === null) {
        console.warn(
          `[renderer] ignored deep-link raw source absent from the authoritative roster: ${intent.instanceId}`,
        )
        void acknowledgeDeepLink(intent).catch(error => {
          reportDeepLinkAckFailure(intent, error)
        })
        return
      }
      // Reject a stale IPC pipe delivery when authority is installed; with no owner
      // yet, hold it for the roster-settle replay, which repeats the exact-proof check.
      if (
        sourceId !== null &&
        sourceLifecyclesRef.current!.capture(sourceId) !== null &&
        !deliveryMatchesCurrentSource(sourceLifecyclesRef.current!, sourceId, intent.sourceFingerprint)
      ) {
        console.warn(`[renderer] ignored stale deep-link source proof before routing: ${sourceId}`)
        void acknowledgeDeepLink(intent).catch(error => {
          reportDeepLinkAckFailure(intent, error)
        })
        return
      }
      const previous = pendingDeepLinkDeliveryRef.current
      const current: DeepLinkDelivery = {
        rawInstanceId: intent.instanceId,
        sourceId,
        sourceFingerprint: intent.sourceFingerprint,
        deliveryId: intent.deliveryId,
        attempt: intent.attempt,
      }
      if (sourceId === null) {
        pendingDeepLinkDeliveryRef.current = current
        if (previous !== null && previous.deliveryId !== current.deliveryId) {
          void acknowledgeDeepLink(previous).catch(error => {
            reportDeepLinkAckFailure(previous, error)
          })
        }
        return
      }
      const decision = routeDeepLinkActivation(
        sourceId,
        isRosterSettled(),
        liveServerIdsRef.current,
        previous?.sourceId ?? null,
      )
      pendingDeepLinkDeliveryRef.current = decision.pendingSourceId === null ? null : current
      if (previous !== null && previous.deliveryId !== current.deliveryId) {
        // View activation is last-intent-wins: commit the superseded id instead
        // of leaving main's single-flight key retained forever.
        void acknowledgeDeepLink(previous).catch(error => {
          reportDeepLinkAckFailure(previous, error)
        })
      }
      if (decision.discarded?.reason === 'missing') {
        console.warn(
          `[renderer] ignored deep-link source absent from the authoritative roster: ${decision.discarded.sourceId}`,
        )
      }
      if (decision.activateSourceId !== null) {
        if (deliveryMatchesCurrentSource(sourceLifecyclesRef.current!, sourceId, current.sourceFingerprint)) {
          selectView(decision.activateSourceId)
        } else {
          console.warn(`[renderer] ignored stale deep-link source proof: ${sourceId}`)
        }
      }
      if (decision.pendingSourceId === null) {
        void acknowledgeDeepLink(current).catch(error => {
          reportDeepLinkAckFailure(current, error)
        })
      }
    })
    const stopDeepLinkReady = bindDeliveryReadiness(window, 'deep-link', () => deepLink.ready())
    return () => {
      stopDeepLinkReady()
      unsubscribe()
    }
  }, [
    sshBridgeReady,
    acknowledgeDeepLink,
    reportDeepLinkAckFailure,
    selectView,
    isRosterSettled,
    liveServerIdsRef,
    pendingDeepLinkDeliveryRef,
    remotesStore,
    sourceLifecyclesRef,
  ])

  /** 挂载后的会话创建由官方列表收敛。重排等其余动作仍拉宿主快照。 */
  useEffect(() => {
    return chamberBridge.onRefresh((sourceId, reason) => {
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      if (
        reason === 'session-create' &&
        mountedSources.getSnapshot()[sourceId] === true &&
        bootTransportOf(sourceId) !== null
      )
        return
      const tag = (mutationRefreshSeqRef.current[sourceId] ?? 0) + 1
      mutationRefreshSeqRef.current[sourceId] = tag
      void refreshAggregate(sourceId, tag)
    })
  }, [mountedSources, refreshAggregate, liveServerIdsRef, mutationRefreshSeqRef])

  useEffect(() => {
    return onClientGraphResyncRequest(sourceId => {
      try {
        if (!resyncInstanceClientGraph(sourceId)) {
          console.warn(`[dsh-chamber] client-graph resync for ${sourceId} skipped: no live plugin subscription`)
        }
      } catch (error) {
        console.warn(`[dsh-chamber] client-graph resync for ${sourceId} threw:`, error)
      }
    })
  }, [])

  /**
   * 工作区**位置意图**（pre-create 半边）：唯一在 wire 之前发布的事实——宿主 create 无条件
   * PREPEND，挂载来源的权威 push 会在 create 回答（以及 id 键回声存在）之前就把新行渲染在
   * 列表头部。记入账本后，投影从第一帧就把该行按在锚点后（withWorkspacePlacements）。收敛点：
   * 权威序把该行移离头部（重排落地 / 追加落地 / 用户拖走）、锚点消失、删除事实、来源离开、TTL。
   */
  useEffect(() => {
    return chamberBridge.onWorkspacePlacement(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      const ledger = recordWorkspacePlacement(
        echoStore.getSnapshot().placement,
        sourceId,
        { path: fact.path, afterWorkspaceId: fact.afterWorkspaceId },
        Date.now(),
      )
      updatePlacement(ledger)
    })
  }, [updatePlacement, echoStore, liveServerIdsRef, sourceLifecyclesRef])
  /**
   * 位置意图的**作废**通道（只发失败侧）：锚点重排 RPC 失败时宿主序就是最终序，意图立刻退场，
   * 行跟随宿主——否则它会停在锚点后直到 TTL 才跳回（迟到一跳比宿主序更糟）。成功侧不发：
   * 位置判据恰好收敛在"该行离开列表头部"那一帧，位置已经正确，无闪回。
   */
  useEffect(() => {
    return chamberBridge.onWorkspacePlacementFailed(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      updatePlacement(
        removePendingPlacement(echoStore.getSnapshot().placement, sourceId, {
          path: fact.path,
          // saga 在 create 之前/附近中止时没有宿主 id：只按请求路径匹配。
          ...(fact.workspaceId === undefined ? {} : { workspaceId: fact.workspaceId }),
        }),
      )
    })
  }, [updatePlacement, echoStore, liveServerIdsRef, sourceLifecyclesRef])
  /**
   * 工作区**删除意图**（pre-delete 半边）：本桥面第二条在 wire 之前发布的事实，与位置意图对偶。
   * 宿主删除先提交"不含该 id 的 workspaceIds"（registry 的 pending-delete 状态写）并发出 order 帧，
   * pinned client store 把新 order 未列的项一律排到最后（`rank.get(id) ?? Number.MAX_SAFE_INTEGER`）
   * ——被删的行因此仍在 items 里、却站在列表末尾，侧栏的 keyed 行动效会把它滑到最后一行；等 unary
   * 返回再记事实，那一帧已经渲染过了（见 workspace-removal.ts 头注）。收敛点：权威列表不再列该 id
   * （挂载 push 的 remove 帧）、失败侧撤下事实、来源离开、TTL。
   */
  useEffect(() => {
    return chamberBridge.onWorkspaceRemoving(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      const now = Date.now()
      const swept = sweepPendingRemovals(echoStore.getSnapshot().removal, now)
      updateRemoval(recordPendingWorkspaceRemoval(swept, sourceId, fact.workspaceId, now))
    })
  }, [updateRemoval, echoStore, liveServerIdsRef, sourceLifecyclesRef])
  /**
   * 删除意图的**失败侧撤回**：unary `workspace/delete` 拒绝/断流时行不会消失，意图必须立刻退场
   * （成功侧不发——权威 remove 帧即收敛点，抢在它前面发 settle 只会与那次 push 抢时序，反而可能
   * 让下沉帧在意图已撤下后才渲染）。
   */
  useEffect(() => {
    return chamberBridge.onWorkspaceRemovingFailed(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      updateRemoval(removePendingWorkspaceRemoval(echoStore.getSnapshot().removal, sourceId, fact.workspaceId))
    })
  }, [updateRemoval, echoStore, liveServerIdsRef, sourceLifecyclesRef])
  /**
   * 工作区创建回声：任一创建出口（侧栏对话框 / Git worktree 插件）上报宿主
   * workspaceId 后记入渲染端账本并并入投影（deriveServers 单一汇合点）。收敛点：
   * 挂载 push 列出同一 workspaceId / 路径（reconcilePendingWorkspaces）、来源离开
   * 注册表或 TTL 到期。这里只记录、不拉取——刷新通道负责"其它行要更新"。
   */
  useEffect(() => {
    return chamberBridge.onWorkspaceCreated(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      const now = Date.now()
      let ledger = sweepPendingWorkspaces(echoStore.getSnapshot().workspace, now)
      ledger = recordPendingWorkspace(
        ledger,
        sourceId,
        {
          workspaceId: fact.workspaceId,
          path: fact.path,
          // Placement anchor：回声行必须渲染在主 checkout 之后，否则会先出现在列表
          // 末尾、挂载收敛时再跳上去；缺省（其它创建入口）= 追加到尾部。
          ...(fact.afterWorkspaceId === undefined ? {} : { afterWorkspaceId: fact.afterWorkspaceId }),
          // 创作意图标题（Git adopt 的分支名）：回声行生来就是最终标签。
          ...(fact.title === undefined ? {} : { title: fact.title }),
        },
        now,
      )
      updateWorkspaceEcho(ledger)
      // 位置意图的**升级**：create 一回答，同一条意图就带上宿主 id 与宿主规范化路径，
      // 行匹配不再依赖路径写法（pre-create 时只有请求路径可用，见 workspace-placement.ts）。
      // 带锚点的创建都会有这条意图。
      if (fact.afterWorkspaceId !== undefined) {
        updatePlacement(
          recordWorkspacePlacement(
            echoStore.getSnapshot().placement,
            sourceId,
            { path: fact.path, afterWorkspaceId: fact.afterWorkspaceId, workspaceId: fact.workspaceId },
            now,
          ),
        )
      } else {
        // 无锚点 = 宿主序（PREPEND / adopt 的 append）就是最终序：该来源**尚未被宿主 id 认领**
        // 的意图一律作废——否则拼写分歧留下的那条既认领不到 id、也退不掉，会在窗口内认领同路径
        // 的下一次无锚创建，把新行搬到旧锚点后（见 removeUnclaimedPlacements）。
        updatePlacement(removeUnclaimedPlacements(echoStore.getSnapshot().placement, sourceId))
      }
    })
  }, [updateWorkspaceEcho, echoStore, liveServerIdsRef, sourceLifecyclesRef, updatePlacement])
  /**
   * 回声的**撤下 / 改写**通道：create 回声没有退场机制——删除会留幽灵行，且
   * **权威挂载 push 也退不掉它**（push 只调和"它列出了什么"；带真实 host id 的行
   * 工作区级动作在宿主上 fail-closed）；重命名则因账本只按路径生成 title 而像没
   * 生效。纯账本改写保持同一性：无匹配条目时返回同一引用，不触发重渲染。
   */
  useEffect(() => {
    return chamberBridge.onWorkspaceRemoved(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      // The removal can change what that source's list SHOULD contain, so it carries
      // the same TTL sweep as the create fact. Identity-preserving: a no-op costs no render.
      let ledger = sweepPendingWorkspaces(echoStore.getSnapshot().workspace, Date.now())
      ledger = removePendingWorkspace(ledger, sourceId, { workspaceId: fact.workspaceId, path: fact.path })
      updateWorkspaceEcho(ledger)
      // 同一撤下也退掉位置意图：窗口内 create → delete 已无可摆放的行。
      updatePlacement(
        removePendingPlacement(echoStore.getSnapshot().placement, sourceId, {
          workspaceId: fact.workspaceId,
          path: fact.path,
        }),
      )
    })
  }, [updateWorkspaceEcho, echoStore, liveServerIdsRef, sourceLifecyclesRef, updatePlacement])
  useEffect(() => {
    return chamberBridge.onWorkspaceRenamed(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      const next = renamePendingWorkspace(echoStore.getSnapshot().workspace, sourceId, fact.workspaceId, fact.title)
      updateWorkspaceEcho(next)
    })
  }, [updateWorkspaceEcho, echoStore, liveServerIdsRef, sourceLifecyclesRef])
  /**
   * 会话创建回声：唯一出口在 wire 成功后发布宿主会话 id，这里记入渲染端账本
   * （与打开意图同栅栏）。成员位解析 best-effort，全部来自 App 手里的权威聚合：
   * ①事实自带 workspaceId → 按宿主 id 找行取路径；②否则按父会话找到**归属**的
   * 工作区；③解析不到也照记（未分组好过缺行，TTL 有界）。记账后立刻请求挂载壳的
   * 官方 session-list 刷新（reason='create'）：unary 侧建出的会话进挂载壳 summaries 原本只有宿主的**异步**广播
   * 一条外源（竞态/丢帧都可能）——强制重读把新 id 直接带进壳、open 的 dispatch 门不必等它；未挂载来源则回声独自撑到下次基线收敛。
   */
  useEffect(() => {
    return chamberBridge.onSessionCreated(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      const now = Date.now()
      const aggregate = watchdogAggregatesRef.current[sourceId]
      const workspaces = aggregate !== undefined && aggregate.state === 'ok' ? aggregate.workspaces : []
      const byId =
        fact.workspaceId === undefined
          ? undefined
          : workspaces.find(workspace => workspace.workspaceId === fact.workspaceId)
      const parentId = fact.parentSessionId
      const byParent =
        byId === undefined && parentId !== undefined
          ? workspaces.find(workspace => workspace.sessionIds.includes(parentId))
          : undefined
      const target = byId ?? byParent
      const workspaceId = fact.workspaceId ?? target?.workspaceId
      const path = target?.path
      let ledger = sweepPendingSessions(echoStore.getSnapshot().session, now)
      ledger = recordPendingSession(
        ledger,
        sourceId,
        {
          sessionId: fact.sessionId,
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(path === undefined || path === '' ? {} : { path }),
          ...(fact.title === undefined ? {} : { title: fact.title }),
          // Echo placement (design 08 §4.2): a checkout creation carries the
          // path, so the derived row lands in its checkout immediately.
          ...(fact.workingDirectory === undefined ? {} : { workingDirectory: fact.workingDirectory }),
          blank: fact.blank,
        },
        now,
      )
      updateSessionEcho(ledger)
      chamberBridge.requestSessionListRefresh(
        sourceId,
        'create',
        fact.blank && fact.workingDirectory === undefined ? fact.sessionId : undefined,
      )
    })
  }, [updateSessionEcho, echoStore, liveServerIdsRef, sourceLifecyclesRef, watchdogAggregatesRef])
  /**
   * 会话回声的撤下半 + 归档墓碑：归档成功做两件事——①退休该会话的待定创建回声；
   * ②记一条本地归档墓碑，让**未挂载来源**上刚归档的行也立刻从列表消失（权威归档
   * 集到达即收敛）。与会话创建事实同栅栏、同账本写入路径。
   */
  useEffect(() => {
    return chamberBridge.onSessionRemoved(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      const now = Date.now()
      const withoutPending = removePendingSession(echoStore.getSnapshot().session, sourceId, fact.sessionId)
      updateSessionEcho(withoutPending)
      const swept = sweepPendingArchives(echoStore.getSnapshot().archive, now)
      const archived = recordPendingArchive(swept, sourceId, fact.sessionId, now)
      updateSessionArchive(archived)
    })
  }, [updateSessionArchive, updateSessionEcho, echoStore, liveServerIdsRef, sourceLifecyclesRef])
  // 会话放置意图的**作废**通道（只发失败侧）：enter 失败后会话已提交在源工作区，行必须立刻
  // 跟随权威 cwd，否则会停在 checkout 行直到回声 TTL；成功侧的收敛点是权威 workingDirectory 投影。
  useEffect(() => {
    return chamberBridge.onSessionPlacementFailed(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      updateSessionEcho(voidPendingSessionPlacement(echoStore.getSnapshot().session, sourceId, fact.sessionId))
    })
  }, [updateSessionEcho, echoStore, liveServerIdsRef, sourceLifecyclesRef])
  /**
   * 恢复事实（I-1）：官方 `workspace/unarchiveSession` 成功后，本地归档墓碑必须同拍
   * 清除——权威集合**不再覆盖**该 id，而墓碑的收敛规则只退休仍被覆盖的 id；不清就会
   * 让「本页归档过、又恢复」的行在冻结视图里继续被隐藏。重列不需要在这里发：挂载 push
   * 的 archive-set 收缩本就走既有的 `planSessionListRefresh` 机器（聚合刷新随 push 落地）。
   */
  useEffect(() => {
    return onSessionRestored(fact => {
      const { sourceId } = fact
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const owner = sourceLifecyclesRef.current!.capture(sourceId)
      if (owner === null) return
      updateSessionArchive(removePendingArchive(echoStore.getSnapshot().archive, sourceId, fact.sessionId))
    })
  }, [updateSessionArchive, echoStore, liveServerIdsRef, sourceLifecyclesRef])
  /**
   * 归档墓碑的权威收敛点：挂载 push 的**权威**归档集命名该 id 即退休（degraded 视图
   * 的空集绝不能传进来）。与其它两个回声收敛点同位置（ready 门之前）。
   */
  const reconcileArchiveEchoes = useCallback(
    (sourceId: string, archivedSessionIds: readonly string[]): void => {
      const next = reconcilePendingArchives(echoStore.getSnapshot().archive, sourceId, archivedSessionIds)
      updateSessionArchive(next)
    },
    [updateSessionArchive, echoStore],
  )
  useEffect(() => {
    return chamberBridge.onInstanceSnapshot((sourceId, snapshot, sourceFingerprint) => {
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const currentSource = sourceLifecyclesRef.current!.capture(sourceId)
      if (currentSource === null || currentSource.fingerprint !== sourceFingerprint) return
      if (snapshot === undefined) {
        // A source with a previous push retains its mounted marker and recency.
        if (snapshotAtRef.current[sourceId] === undefined) mountedSources.withdraw(sourceId)
        return
      }
      // Only a replacement snapshot supersedes an independent list read.
      // Unmounting a producer supplies no new rows during a reconnect.
      aggregatePollSeqRef.current[sourceId] = (aggregatePollSeqRef.current[sourceId] ?? 0) + 1
      aggregateRequestOwnersRef.current!.retire([sourceId])
      mountedSources.mark(sourceId)
      const receivedAt = Date.now()
      snapshotAtRef.current[sourceId] = receivedAt
      // 成功验证：push 与 unary 提交同权，记水位并撤下呈现。
      factsAtRef.current[sourceId] = receivedAt
      setUnverified(prev => (prev.includes(sourceId) ? prev.filter(id => id !== sourceId) : prev))
      {
        // TTL first, then retire what the authoritative list covers: an entry it lists has no job left.
        const swept = sweepPendingWorkspaces(echoStore.getSnapshot().workspace, Date.now())
        const reconciled = reconcilePendingWorkspaces(swept, sourceId, snapshot.workspaces)
        updateWorkspaceEcho(reconciled)
      }
      {
        // 位置意图的权威收敛点：权威序把该行移离列表头部（重排落地 / 追加落地 / 用户拖走）
        // 即退休；锚点消失同样退休。行尚未进权威列表时保留——它的工作还没开始。
        const swept = sweepPendingPlacements(echoStore.getSnapshot().placement, Date.now())
        const reconciled = reconcilePendingPlacements(swept, sourceId, snapshot.workspaces)
        updatePlacement(reconciled)
      }
      {
        // 删除意图的权威收敛点：权威 workspace 列表不再列该 id（remove 帧到达）即退休。空列表
        // 不算证据（部分/瞬时基线判不了），保留给 TTL。成功侧刻意不提前退休：RPC 回答可能先于
        // 下沉帧的渲染提交到达，早退会把那一帧的纠正弄丢。
        const swept = sweepPendingRemovals(echoStore.getSnapshot().removal, Date.now())
        const reconciled = reconcilePendingRemovals(swept, sourceId, snapshot.workspaces)
        updateRemoval(reconciled)
      }
      // 会话回声的权威收敛点：挂载壳的 follow 基线把该会话**归属**到某工作区（成员位，
      // 含合成行）即退休可见性半边；带 checkout 放置意图（workingDirectory）的条目还要等
      // 权威**放置事实**（该行自身投影出 workingDirectory）才退休——enter 是第二次 unary，
      // 承载成员位的 push 一定先带着源 cwd 到达（design 08 §4.2 的「不先落源行再跳」）。
      {
        const swept = sweepPendingSessions(echoStore.getSnapshot().session, Date.now())
        const reconciled = reconcilePendingSessions(swept, sourceId, snapshot.workspaces, snapshot.sessions)
        updateSessionEcho(reconciled)
      }
      // 归档墓碑收敛只认挂载壳 follow 的 archiveSetKnown 事实；degraded 的空集绝不能传进去。
      if (snapshot.archiveSetKnown === true) {
        reconcileArchiveEchoes(sourceId, snapshot.archivedSessionIds)
      }
      // A mounted ctx can deliver a late notification after its transport died: keep
      // producer ownership, but never overwrite the authoritative row; next ready edge refreshes.
      if (!readyAggregateSourcesRef.current.has(sourceId)) return
      // archive-cleanup convergence: an archived-set SHRINK in a mounted push is the
      // client-observable "a purge completed" signal; purged rows can linger in this
      // ctx's official summaries and would open with session/not-found once the set
      // stops covering them. planSessionListRefresh runs on EVERY ready push:
      // removed-but-listed ids become pending ghosts and the ctx re-runs its OFFICIAL
      // session-list refresh (coalesced by SESSION_LIST_REFRESH_COALESCE_MS), whose
      // push clears them. Remember the PRE-update authoritative archive set as the
      // shrink baseline — ORDER IS LOAD-BEARING (updating first hides the shrink).
      const rememberedArchiveSet = authoritativeArchiveSetRef.current[sourceId]
      if (snapshot.archiveSetKnown === true) {
        authoritativeArchiveSetRef.current[sourceId] = snapshot.archivedSessionIds
      }
      const decision = planSessionListRefresh(
        watchdogAggregatesRef.current[sourceId],
        snapshot,
        sessionListRefreshPendingRef.current[sourceId],
        rememberedArchiveSet,
      )
      if (decision.pending.length > 0) sessionListRefreshPendingRef.current[sourceId] = decision.pending
      else delete sessionListRefreshPendingRef.current[sourceId]
      if (decision.request) {
        const now = Date.now()
        if (
          shouldRequestSessionListRefresh(
            sessionListRefreshAtRef.current[sourceId],
            now,
            SESSION_LIST_REFRESH_COALESCE_MS,
          )
        ) {
          sessionListRefreshAtRef.current[sourceId] = now
          chamberBridge.requestSessionListRefresh(sourceId)
        }
      }
      setAggregates(prev => {
        const current = prev[sourceId]
        // 代际清空窗口（vendor clear 投影 store）里缺 title 的行不得回退已知投影事实（标签；
        // 规则与硬边界见 retainSessionLabels）。只丢这些事实的推送与 current 内容签名相同，被去重门吃掉。
        const retained =
          current !== undefined && current.state === 'ok'
            ? { ...snapshot, sessions: retainSessionLabels(current.sessions, snapshot.sessions) }
            : snapshot
        // A7 ⑤：新对象每拍必算一次；store 里旧对象的签名走身份缓存（去重语义不变）。
        const retainedSignature = instanceSnapshotSignature(retained)
        if (current !== undefined && current.state === 'ok' && snapshotSignatureOf(current) === retainedSignature)
          return prev
        const stored = { state: 'ok' as const, ...retained, error: null }
        committedSnapshotSignatures.set(stored, retainedSignature)
        return { ...prev, [sourceId]: stored }
      })
      // 收割完成：该源的首个挂载推送就是权威基线，标记已满足并立即回收后台壳；非收割
      // 挂载的推送同样满足基线需求——不标记会让已推送过的源在回收后又被收割白 boot 一次。
      if (harvestIntentRef.current.has(sourceId)) {
        harvestIntentRef.current.delete(sourceId)
        harvestStateRef.current[sourceId] = harvestSatisfied(harvestStateRef.current[sourceId])
        // 保留最后收割的壳当温壳：省掉一次完整后台 boot，并让该源的运行时状态
        // 事实保持在线；仅当还有别的收割候选时才回收，把唯一后台槽让给基线恢复。
        if (
          shouldReclaimHarvestedShell(harvestCandidatesRef.current, sourceId, id =>
            harvestPending(harvestStateRef.current[id]),
          )
        )
          reclaimViewRef.current(sourceId, 'harvest')
      } else {
        harvestStateRef.current[sourceId] = harvestSatisfied(harvestStateRef.current[sourceId])
      }
    })
  }, [
    aggregatePollSeqRef,
    aggregateRequestOwnersRef,
    authoritativeArchiveSetRef,
    echoStore,
    factsAtRef,
    harvestCandidatesRef,
    harvestIntentRef,
    harvestStateRef,
    liveServerIdsRef,
    mountedSources,
    readyAggregateSourcesRef,
    reclaimViewRef,
    reconcileArchiveEchoes,
    sessionListRefreshAtRef,
    sessionListRefreshPendingRef,
    setAggregates,
    setUnverified,
    snapshotAtRef,
    sourceLifecyclesRef,
    updatePlacement,
    updateRemoval,
    updateSessionEcho,
    updateWorkspaceEcho,
    watchdogAggregatesRef,
  ])

  useEffect(() => {
    return chamberBridge.onPluginDiagnostic((sourceId, diagnostic) => {
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      setPluginDiagnostics(prev => {
        if (diagnostic === undefined) {
          if (prev[sourceId] === undefined) return prev
          const next = { ...prev }
          delete next[sourceId]
          return next
        }
        return { ...prev, [sourceId]: diagnostic }
      })
    })
  }, [liveServerIdsRef, setPluginDiagnostics])

  useEffect(() => {
    // 保持一次性读取：Swift shim 与 preload 同序，surface 在则 dshVersion 非
    // null；此处不做与 Electron 不同的有界重读。
    const version = window.dshChamber?.dshVersion ?? undefined
    if (version === undefined) return
    setHostFacts(prev => {
      const existing = prev[LOCAL_INSTANCE_ID]
      if (existing?.dshVersion === version) return prev
      return { ...prev, [LOCAL_INSTANCE_ID]: { ...(existing ?? {}), dshVersion: version } }
    })
  }, [setHostFacts])

  /** 每来源 ctx 的运行时事实上报：report 覆盖、clear 删除；同时推进该来源完成点（修正臂）。 */
  useEffect(() => {
    type RuntimeReportListener = Parameters<typeof chamberBridge.onRuntimeReport>[0]
    const handleRuntimeReport: RuntimeReportListener = (sourceId, report, sourceFingerprint) => {
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const currentSource = sourceLifecyclesRef.current!.capture(sourceId)
      if (currentSource === null || currentSource.fingerprint !== sourceFingerprint) return
      factsStore.setRuntime(prev => {
        if (report === undefined) {
          if (prev[sourceId] === undefined) return prev
          const next = { ...prev }
          delete next[sourceId]
          return next
        }
        // identity-preserving：同内容上报不换 state 对象，避免每次上报重派生 servers。
        // A6：新 report 的签名每次上报只算一次；已提交对象的签名走身份缓存（去重语义不变）。
        const signature = runtimeReportSignature(report)
        const current = prev[sourceId]
        if (current !== undefined && reportSignatureOf(current) === signature) {
          // 事实权威门的年龄输入（design 19 §3.5）：同内容上报只刷新 liveness 戳，不换对象。
          current.reportedAt = Date.now()
          return prev
        }
        const stored: InstanceRuntimeReport = { ...report, reportedAt: Date.now() }
        committedReportSignatures.set(stored, signature)
        return { ...prev, [sourceId]: stored }
      })
      if (report === undefined) {
        // 壳上报撤回（shell 重连/重 boot 窗口）：provenance = 壳轨——facts 载体未换代，
        // 只清壳轨（shellSeeded 复位 + 每会话壳位清空，恢复后首份壳/虚拟报只播种）。
        // facts 轨 watermarks 与账本守卫原样保留：窗口内到达的 observed 完成必须仍恰好
        // 通知一次（C1）；prevRunning 保留 ⇒ 虚拟接管按 facts 逐行边沿武装蓝点。事实
        // 载体真正换代的路径（gateway teardown / mux teardown / notReady 删 runtime）
        // 仍走 withdrawSource 的整代撤回（scope='all'，缺省）。
        withdrawSource(sourceId, 'shell')
        return
      }
      // runtime report 的同步权威就是 factsStore：store 写入后，同一事件轮到达的 facts 快照、
      // 重算与收敛读到的都是最新壳行，不依赖渲染期赋值（v5 §3.2）。
      // 单入口收敛（设计 19 + goal-aware v5 §3.2–§3.4）：壳行与当前 facts 快照在 observeSource
      // 里做权威合并（新鲜壳行优先 / 非 stale facts / unknown），候选（壳边沿、ask/request、
      // facts 水位）交唯一 reconcile；本处只接线 + emit。
      const factsSnapshot = factsStore.getSnapshot().session[sourceId]
      const batch = observeSource({
        state: completionObservationRef.current.get(sourceId),
        sourceId,
        identity: completionIdentity(sourceFingerprint, bootToken),
        pageBoot: bootVerdict,
        shell: { rows: report.sessions, ...(report.stale === true ? { stale: true } : {}) },
        shellReport: true,
        facts: factsChannelOf(factsSnapshot),
      })
      completionObservationRef.current.set(sourceId, batch.state)
      applyObservationBatch({
        ledger: completeLedgerRef.current,
        sourceId,
        batch,
        sink: {
          emitNotification: (notification, result) => {
            // I1：壳行的生产者运行身份优先，其次事件序/水位；host updatedAt 是 outbox
            // 跨通道关联的同一锚点。两条证据由此共用一个 key，不会各发一条横幅。
            const row = report.sessions[notification.sessionId]
            // 壳 sink 锚点：壳通道自身的 settled 锚点挡住「producer 重置后的同一次完成重放」——
            // 与 facts sink 共用 completionAlreadySettled；无标记/无锚点 = fail-open，
            // 只影响抑制，不影响投递（open 面见 design 19 通知壳 sink 的 runtimeSettled 锚点）。
            if (
              notification.kind === 'complete' &&
              completionAlreadySettled(
                completeLedgerRef.current.runtimeSettled(sourceId),
                notification.sessionId,
                row?.updatedAt,
              )
            ) {
              return
            }
            const runId =
              notification.kind !== 'complete'
                ? undefined
                : notificationRunId({
                    sourceFingerprint,
                    sessionId: notification.sessionId,
                    ...(row?.runId === undefined ? {} : { runId: row.runId }),
                    ...(notification.completionSeq === undefined ? {} : { completionSeq: notification.completionSeq }),
                    ...(notification.watermark === undefined ? {} : { watermark: notification.watermark }),
                  })
            emitSessionNotification({
              sourceId,
              sourceFingerprint,
              sessionId: notification.sessionId,
              kind: notification.kind,
              ...(notification.watermark === undefined ? {} : { watermark: notification.watermark }),
              ...(notification.title === undefined ? {} : { title: notification.title }),
              ...(notification.origin === undefined ? {} : { origin: notification.origin }),
              ...(result.pendingAge === undefined ? {} : { pendingAge: result.pendingAge }),
              ...(runId === undefined ? {} : { runId }),
              ...(row?.updatedAt === undefined ? {} : { hostObservedAt: row.updatedAt }),
            })
          },
          countDisposition: outcome => notificationLedger.countReconcile(outcome),
          persist: immediate => persistCompletionLedger(immediate),
        },
      })
      // 完成点步进：官方位在通道行上，这里只推进 N-ctx 修正臂（completion-arm.ts）；
      // 「谁在阅读」= attended（paintedView ∧ 页面注意力 page-attention；focus 只作缺壳回退）。
      stepCompletionArmFor(sourceId)
    }
    return chamberBridge.onRuntimeReport((sourceId, report, sourceFingerprint) => {
      guardStep.guard(sourceId, 'runtime-report', () => handleRuntimeReport(sourceId, report, sourceFingerprint))
    })
  }, [
    bootToken,
    bootVerdict,
    completeLedgerRef,
    completionObservationRef,
    emitSessionNotification,
    factsStore,
    guardStep,
    liveServerIdsRef,
    persistCompletionLedger,
    sourceLifecyclesRef,
    stepCompletionArmFor,
    withdrawSource,
  ])
}
