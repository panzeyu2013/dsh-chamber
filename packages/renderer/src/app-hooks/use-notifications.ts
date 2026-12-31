/**
 * 通知投影 / 完成点装配簇：App.tsx 的投影回调原样抽出（含步骤 guard 与立即落盘出入口）。
 * 通知规则本体在既有纯模块（notification-projection / complete-ledger / notification-outbox /
 * notification-ledger）里；完成未读规则本体在 client-core（completion-arm.ts +
 * projectRuntimeFacts / mergeRuntimeFacts），官方 sessionStatus.completionUnread 是唯一权威。
 *
 * 本 hook 只做装配：读 refs → 步进 N-ctx 修正臂（写内存 store）→ 节流落盘通知三表。
 *
 * 完成通知：生产脊柱是 reconcile（完成观测组装 → applyObservationBatch）；native 投递
 * 只有一个出口——durable outbox（run 身份 key + 稳定 eventKey）：观测先入 journal，
 * host 的 shown/suppressed 回执才出队，失败按退避重放。无 host 身份的壳边沿在回执后记
 * runtimeSettled 待归属标记，facts 侧同一次完成按 host updatedAt 锚点认领运行身份、
 * 绝不二次发横幅。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { chamberBridge, stepCompletionArm, type InstanceAggregate } from '@dsh-chamber/dsh-chamber-client-core'
import { clearAttendedSessionArm, clearSessionArm, type CompletedStore } from '../host/completed-store.ts'
import type { ViewStore } from '../host/view-store.ts'
import type { FactsStore } from '../host/facts-store.ts'
import { completionAlreadySettled, type CompleteLedger } from '../complete-ledger.ts'
import {
  applyObservationBatch,
  completionIdentity,
  factsChannelOf,
  observeSource,
  withdrawShellTrack,
  type SourceObservationState,
} from '../completion-observation.ts'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { notificationRunId } from '../notifications/identity.ts'
import { notificationLedger } from '../notifications/ledger.ts'
import type { NotificationOutbox } from '../notifications/outbox.ts'
import { completionWatermark } from '../watermark.ts'
import { isFactsDecisionUsable, type SessionFactsSnapshot } from '../session-facts-source.ts'
import { currentPageForeground, subscribePageForeground } from '../page-attention.ts'
import { virtualRuntimeReport } from '../virtual-runtime-report.ts'
import {
  createNotificationSaveCoalescer,
  saveNotifications,
  type NotificationPayload,
  type NotificationSaveCoalescer,
  type NotificationStorageLike,
} from '../notifications/store.ts'
import { createStepGate, type StepGate } from '../step-gate.ts'
import { createLatestSlot, createStepPool, type StepPool } from './facts-apply-pool.ts'
import {
  createFactsHealthRecorder,
  createFactsStepGuard,
  type FactsHealthRecorder,
  type FactsStepGuard,
} from '../facts-health.ts'

import { useNotificationDelivery, type SessionNotificationRequest } from './use-notification-delivery.ts'
export type { SessionNotificationRequest } from './use-notification-delivery.ts'
export interface NotificationsDeps {
  /** 通知组装镜像：onRuntimeReport effect（依赖 []）经 ref 读取最新值。 */
  aggregates: Record<string, InstanceAggregate>
  serverLabels: Record<string, string>
  /** 完成门/补臂共用的屏上事实（paintedView 的渲染期镜像；与页面注意力合成 attended）。 */
  viewStore: ViewStore
  /** 已挂载来源的运行时事实（渲染期镜像）。 */
  liveServerIdsRef: { current: ReadonlySet<string> }
  factsStore: FactsStore
  sourceLifecyclesRef: { current: SourceOwnershipRegistry | null }
  /** 会话打开意图（sourceId → sessionId；App 唯一写者）。无壳来源无可读的 current，
   *  它是"已读"的唯一事实（点开即消点，boot 失败也成立）。 */
  openIntents: Readonly<Record<string, string>>
  /** 每来源每会话的上一份 channel running 位（修正臂的边沿记忆）。 */
  prevRunningRef: { current: Record<string, Record<string, boolean>> }
  /** App 的完成点 store：官方位之外只放修正臂（内存、行键控、不扫描）。 */
  completedStore: CompletedStore
  completeLedgerRef: { current: CompleteLedger }
  /** native 投递 journal（唯一 native 调用层的队列；durable）。 */
  notificationOutboxRef: { current: NotificationOutbox }
  /** 完成观测状态（v5 §3.2；与桥侧 onRuntimeReport 共用同一份 Map）。 */
  completionObservationRef: { current: Map<string, SourceObservationState> }
  /** 页代 token 与判定（§3.5；identity 与 reconcile 的 boot 都读它）。 */
  bootToken: string
  bootVerdict: 'same' | 'fresh'
  notificationStorageRef: { current: NotificationStorageLike | undefined }
  notificationSaveTimerRef: { current: ReturnType<typeof setTimeout> | null }
  /** 通知落盘入口：hook 把最新 flush 写进它（App 的 pagehide effect 读）。 */
  flushNotificationsRef: { current: () => void }
}

export interface NotificationsProjection {
  schedulePersistNotifications: () => void
  /** 完成点步进（唯一入口）：官方位在通道行上，这里只推进 N-ctx 修正臂。 */
  stepCompletionArmFor: (sourceId: string) => void
  emitSessionNotification: (request: SessionNotificationRequest) => boolean
  applySessionFacts: (sourceId: string, snapshot: SessionFactsSnapshot | undefined) => void
  /** reconcile 批次的落盘出口（immediate ⇒ 微任务合并，否则 1s 节流）。 */
  persistCompletionLedger: (immediate: boolean) => void
  /** 关键路径 flush（pagehide / hidden / unmount）：取消待办并同步落最新状态。 */
  notificationImmediateSave: NotificationSaveCoalescer
  /** 步骤级 never-throw 包装：桥面 runtime 上报等外部 listener 的失败面（同环 + 同 loud 纪律）。 */
  guardStep: FactsStepGuard
  /**
   * 来源撤回，按 provenance 分域（C1）：
   *  - `'all'`（缺省；facts 源退役 / 观察者换代 / 来源断连）——事实与壳两轨一并作废；
   *  - `'shell'`（桥面 `report === undefined`，facts 载体未换代）——只清壳轨转移记忆，
   *    facts 轨（factsSeeded/factsWatermark）与账本去重守卫原样保留：窗口内到达的
   *    observed 完成仍按「水位严格前进」恰好通知一次，修正臂记忆也不清（窗口内按
   *    facts 逐行边沿武装）。
   */
  withdrawSource: (sourceId: string, scope?: WithdrawScope) => void
}

/**
 * 撤回作用域（C1 分域）：
 *  - `'shell'`：壳上报撤回（facts 载体未换代）——只清壳轨；
 *  - `'all'`：事实载体真正换代 / 来源退役——整代撤回（现状不变）。
 */
export type WithdrawScope = 'shell' | 'all'

export function useNotifications(deps: NotificationsDeps): NotificationsProjection {
  const {
    viewStore,
    factsStore,
    liveServerIdsRef,
    openIntents,
    sourceLifecyclesRef,
    prevRunningRef,
    completedStore,
    completeLedgerRef,
    notificationOutboxRef,
    completionObservationRef,
    bootToken,
    bootVerdict,
    notificationStorageRef,
    notificationSaveTimerRef,
    flushNotificationsRef,
  } = deps

  /** 打开意图只在步进时按 sourceId 读最新值：ref 保持步进回调的依赖稳定（无 stale 闭包）。 */
  const openIntentsRef = useRef(openIntents)
  openIntentsRef.current = openIntents

  /** 事实健康环（本 hook 的记录点：派生异常写它，never-throw；观察者不可判由生命周期 hook 采样）。 */
  const factsHealthRef = useRef<FactsHealthRecorder | null>(null)
  factsHealthRef.current ??= createFactsHealthRecorder()
  /** 步骤级 never-throw 包装：派生 / 收敛 / facts 应用与 runtime 上报的唯一失败面。 */
  const factsStepGuardRef = useRef<FactsStepGuard | null>(null)
  factsStepGuardRef.current ??= createFactsStepGuard(factsHealthRef.current)
  const factsStepGuard = factsStepGuardRef.current

  /**
   * 通知三表写盘（≤1 次/秒节流；pagehide/hidden 立即 flush）。内存是权威，键只是缓存。
   * never-throw。修正臂是纯内存，不在这里落盘。
   */
  const flushNotifications = useCallback((): void => {
    notificationOutboxRef.current.flush()
    if (notificationSaveTimerRef.current !== null) {
      clearTimeout(notificationSaveTimerRef.current)
      notificationSaveTimerRef.current = null
    }
    const payload: NotificationPayload = {
      v: 1,
      notifiedRuns: completeLedgerRef.current.notifiedRunTable(),
      pending: completeLedgerRef.current.pendingTable(),
      outcomes: completeLedgerRef.current.outcomesTable(),
    }
    saveNotifications(notificationStorageRef.current, payload)
  }, [completeLedgerRef, notificationOutboxRef, notificationSaveTimerRef, notificationStorageRef])
  flushNotificationsRef.current = flushNotifications
  // Immediate updates coalesce in one task. Hidden/pagehide still flush synchronously.
  const notificationImmediateSave = useMemo(
    () => createNotificationSaveCoalescer(() => flushNotificationsRef.current()),
    [flushNotificationsRef],
  )
  const schedulePersistNotifications = useCallback((): void => {
    if (notificationSaveTimerRef.current !== null) return
    notificationSaveTimerRef.current = setTimeout(() => {
      notificationSaveTimerRef.current = null
      flushNotificationsRef.current()
    }, 1_000)
  }, [flushNotificationsRef, notificationSaveTimerRef])
  /** reconcile 批次的落盘出口（immediate ⇒ 微任务合并，否则 1s 节流）。 */
  const persistCompletionLedger = useCallback(
    (immediate: boolean): void => {
      if (immediate) notificationImmediateSave.request()
      else schedulePersistNotifications()
    },
    [schedulePersistNotifications, notificationImmediateSave],
  )

  /**
   * 一个来源的完成点步进（唯一出口的实体）：官方位经通道行呈现，本步只补 N-ctx 修正臂。
   * 武装面 = **不在注意力中**（!attended）的有壳来源 mainView 持有的 current 行，**并集**
   * 无 ctx（facts-only provenance）来源的逐行 host running→idle 边沿 + 上游 beforeBaseline
   * 支（首见 idle）；后者带 `factsOnly` 显式来源，绝不靠 current === undefined 推断。规则
   * 本体在 client-core completion-arm.ts；"谁在阅读" = attended（paintedView 屏上 ∧ 页面
   * 注意力 currentPageForeground()）∪ 无壳来源的打开意图，不是桥发布的 activeView（选择）。
   * 页面注意力缺 active（旧壳 / web 直开）时在 page-attention 层回退 document.hasFocus()。
   * 无 ctx 上报时行源是该 facts 快照的判定侧投影（virtual-runtime-report.ts，只读、不物化）。
   */
  const stepArmNow = useCallback(
    (sourceId: string): void => {
      if (sourceId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(sourceId)) return
      const runtime = factsStore.getSnapshot().runtime[sourceId]
      // 判定侧读回退：无 ctx 上报的来源用 facts 快照的虚拟投影（不物化、不新增写者）。
      const virtual =
        runtime === undefined ? virtualRuntimeReport(factsStore.getSnapshot().session[sourceId]) : undefined
      const report = runtime ?? virtual
      const next = stepCompletionArm(
        completedStore.getSnapshot()[sourceId] ?? {},
        prevRunningRef.current[sourceId] ?? {},
        {
          current: runtime?.current,
          rows: report?.sessions,
          painted: viewStore.getSnapshot().painted === sourceId,
          foreground: currentPageForeground(),
          listComplete: report?.listComplete === true,
          // 基数已知位只属于虚拟投影（有壳路径无消费者，inert）。
          listKnown: virtual?.listKnown === true,
          stale: report?.stale === true,
          factsOnly: runtime === undefined && virtual !== undefined,
          readIntent: openIntentsRef.current[sourceId],
        },
      )
      if (!next.changed) return
      prevRunningRef.current[sourceId] = next.running
      completedStore.setSource(sourceId, next.arms)
    },
    [completedStore, factsStore, liveServerIdsRef, prevRunningRef, viewStore],
  )
  /**
   * 完成修正臂的 never-throw 出口 + 它的重入闸（本步末尾写 completedStore，见 step-gate.ts）。
   */
  const stepArmGateRef = useRef<StepGate | null>(null)
  const stepArmGuardedRef = useRef<(sourceId: string) => void>(() => {})
  stepArmGuardedRef.current = (sourceId: string): void => {
    factsStepGuard.guard(sourceId, 'completion-arm', () => stepArmNow(sourceId))
  }
  stepArmGateRef.current ??= createStepGate(sourceId => {
    stepArmGuardedRef.current(sourceId)
  })
  const stepCompletionArmFor = useCallback((sourceId: string): void => {
    stepArmGateRef.current?.request(sourceId)
  }, [])
  /**
   * 显式用户已读事实（design 06 §4.9）：行菜单「标为已读」成功写回后，侧栏经
   * chamberBridge 上报。修正臂是 App 的**推断**，用户显式决定必须清掉该行——否则
   * 只由臂点亮的行（隐藏壳 mainView-retained current / 无壳逐行边沿）点「标为已读」
   * 无任何可见变化。行键控（绝不扫描）；仅读方向上报，mark-unread 由官方
   * `completionUnread` 位接手。清表后走同一出口重步进，保持 running 边沿记忆一致。
   */
  useEffect(
    () =>
      chamberBridge.onSessionMarkedRead((sourceId, sessionId, sourceFingerprint) => {
        // 来源代栅栏：只清「当前发布代」的行——旧代迟到的 mark 回执不得清新代同 id 的臂。
        const current = chamberBridge.getServers().find(server => server.id === sourceId)
        if (current === undefined) return
        if (sourceFingerprint !== undefined && current.sourceFingerprint !== sourceFingerprint) return
        if (!clearSessionArm(completedStore, sourceId, sessionId)) return
        stepCompletionArmFor(sourceId)
      }),
    [completedStore, stepCompletionArmFor],
  )
  /**
   * facts 应用的**每来源重入闸**（React #185 环的唯一收口，新点）。
   *
   * WHY：`apply-session-facts` 末尾写 factsStore（`useSyncExternalStore` 订阅面），写入触发的
   * 同步渲染若在同一调用栈再回调本步即成嵌套环，React 以 #185 中止、异常被守卫吞掉后**整拍作废**
   * （历史证据见 `dsh-chamber.authority-log.v1`）。
   *
   * 认领集合由当次 apply 直接传给 reconcile，各来源独立。修正臂仍经自己的重入闸。
   *
   * 载荷：重入被延后时只保留**最新**一份（快照累积且游标单调，见 session-facts-source），
   * 故延迟补跑不会用旧帧覆盖新帧；非重入调用仍同步执行（闸契约）。
   */
  const [pendingFacts] = useState(() => createLatestSlot<SessionFactsSnapshot | undefined>())
  const runApplyRef = useRef<(sourceId: string) => void>(() => {})
  runApplyRef.current = (sourceId: string): void => {
    const slot = pendingFacts.take(sourceId)
    if (!slot.found) return
    factsStepGuard.guard(sourceId, 'apply-session-facts', () => applySessionFactsNow(sourceId, slot.value))
  }
  const applyPoolRef = useRef<StepPool | null>(null)
  applyPoolRef.current ??= createStepPool(sourceId => {
    runApplyRef.current(sourceId)
  })
  const emitSessionNotification = useNotificationDelivery(deps, schedulePersistNotifications)

  /**
   * 完成观测组装 + 收敛的**实体**（facts 轨的唯一入口；壳轨在桥的 onRuntimeReport 里用同一
   * 对纯函数，壳行经 factsStore.runtime 同步镜像可见）。每份观测都跑 reconcile（§3.3）；
   * 每次处置/清 pending/撤回都按 §3.5 落盘。never-throw 出口是同名的 reconcileCompletions。
   *
   * D1 移植（身份门 / settleFence 等价门）：reconcile 出口的 complete 先算运行身份——
   * 已交付过的 run 不再发；被本拍 pending 壳边沿认领的会话让行；无 host 身份的运行时
   * 完成已获原生回执（runtimeSettled）且 facts 行不晚于锚点 ⇒ 只认领身份不重发。
   */
  const reconcileCompletionsNow = useCallback(
    (sourceId: string, pendingClaims?: ReadonlySet<string>): void => {
      const owner = sourceLifecyclesRef.current?.capture(sourceId)
      if (owner === null || owner === undefined) return
      const snapshot = factsStore.getSnapshot()
      const runtime = snapshot.runtime[sourceId]
      // 同一读回退：facts-only 来源的虚拟上报在本批充当壳报（唯一的壳边沿裁决点仍在本函数）。
      const virtual = runtime === undefined ? virtualRuntimeReport(snapshot.session[sourceId]) : undefined
      const shellReport = runtime ?? virtual
      const batch = observeSource({
        state: completionObservationRef.current.get(sourceId),
        sourceId,
        identity: completionIdentity(owner.fingerprint, bootToken),
        pageBoot: bootVerdict,
        ...(shellReport === undefined
          ? {}
          : {
              shell: {
                rows: shellReport.sessions,
                ...(shellReport.stale === true ? { stale: true } : {}),
              },
              // 有壳路径保持"复用当前壳行"（无 shellReport）；只有虚拟批是新"壳报"。
              ...(virtual === undefined ? {} : { shellReport: true }),
            }),
        facts: factsChannelOf(snapshot.session[sourceId]),
      })
      completionObservationRef.current.set(sourceId, batch.state)
      applyObservationBatch({
        ledger: completeLedgerRef.current,
        sourceId,
        batch,
        sink: {
          emitNotification: (notification, result) => {
            const runId =
              notification.kind !== 'complete'
                ? undefined
                : notificationRunId({
                    sourceFingerprint: owner.fingerprint,
                    sessionId: notification.sessionId,
                    ...(notification.completionSeq === undefined ? {} : { completionSeq: notification.completionSeq }),
                    ...(notification.watermark === undefined ? {} : { watermark: notification.watermark }),
                  })
            if (notification.kind === 'complete' && runId !== undefined) {
              // 身份门：同一运行已经交付过（迁移哨兵绝不等值于活身份，迁移会话仍发一次）。
              if (completeLedgerRef.current.notifiedRun(sourceId, notification.sessionId) === runId) return
              // 本拍 pending 壳边沿已认领这次完成：它自己会投递（同 key 幂等），facts 侧让行。
              if (pendingClaims?.has(notification.sessionId)) return
              const settled = completeLedgerRef.current.runtimeSettled(sourceId)
              if (settled.has(notification.sessionId)) {
                const anchor = settled.get(notification.sessionId)
                // 刻意的**原始行**读（不经 factsDecisionInput）：这一处只做「同一次完成的抑制」，
                // 既不能武装也不能推进任何账本，可判性门对它没有语义（缺行/不可判时 factsRow
                // undefined ⇒ 早退条件为假 ⇒ 让行，与 suppress-only 的方向一致）。任何会**武装**
                // 分叉的读必须走 session-facts-source 的判据元组。
                const factsRow = snapshot.session[sourceId]?.rows[notification.sessionId]
                // 锚点缺失（无 host 时间）或 facts 行不晚于锚点 = 同一次完成：认领不重发。
                // 行严格更新 ⇒ 属于下一轮运行，照常通知。比较本体与壳 sink 共用
                // completionAlreadySettled；anchor 缺失的 legacy 抑制是 facts 侧语义，留在本处。
                if (
                  anchor === undefined ||
                  completionAlreadySettled(settled, notification.sessionId, factsRow?.updatedAt)
                ) {
                  completeLedgerRef.current.setNotifiedRun(sourceId, notification.sessionId, runId)
                  persistCompletionLedger(true)
                  return
                }
              }
            }
            emitSessionNotification({
              sourceId,
              sourceFingerprint: owner.fingerprint,
              sessionId: notification.sessionId,
              kind: notification.kind,
              ...(notification.watermark === undefined ? {} : { watermark: notification.watermark }),
              ...(notification.completionSeq === undefined ? {} : { completionSeq: notification.completionSeq }),
              ...(notification.title === undefined ? {} : { title: notification.title }),
              ...(notification.origin === undefined ? {} : { origin: notification.origin }),
              ...(result.pendingAge === undefined ? {} : { pendingAge: result.pendingAge }),
              ...(runId === undefined ? {} : { runId }),
            })
          },
          countDisposition: outcome => notificationLedger.countReconcile(outcome),
          persist: immediate => persistCompletionLedger(immediate),
        },
      })
    },
    [
      emitSessionNotification,
      persistCompletionLedger,
      factsStore,
      completionObservationRef,
      completeLedgerRef,
      sourceLifecyclesRef,
      bootToken,
      bootVerdict,
    ],
  )

  /** never-throw 出口（**不经闸**：它必须与 apply 的认领写入同栈配对，见上方 applyPoolRef 注释）。 */
  const reconcileCompletions = useCallback(
    (sourceId: string, pendingClaims?: ReadonlySet<string>): void => {
      factsStepGuard.guard(sourceId, 'reconcile-completions', () => reconcileCompletionsNow(sourceId, pendingClaims))
    },
    [reconcileCompletionsNow, factsStepGuard],
  )

  /** facts 快照到达的**实体**（probe / SSE delta / resync 共用）：先按可判快照补通知证据，再走同一观测组装 + reconcile，最后推进完成点（修正臂）。 */
  const applySessionFactsNow = useCallback(
    (sourceId: string, snapshot: SessionFactsSnapshot | undefined): void => {
      if (snapshot === undefined) {
        factsStore.dropSession(sourceId)
        // facts 通道消失 = 一次观测（running 权威回落壳行，goal 回落壳行/unknown）；不 emit，
        // 只让收敛器看到最新事实。
        reconcileCompletions(sourceId)
        stepCompletionArmFor(sourceId)
        return
      }
      // 完成证据关联只认可判快照（stale 快照不作证据）。
      const usable = isFactsDecisionUsable(snapshot)
      factsStore.setSession(prev => (prev[sourceId] === snapshot ? prev : { ...prev, [sourceId]: snapshot }))
      let pendingSessions: Set<string> | undefined
      if (usable) {
        // 同代 outbox 条目认领宿主证据后，由原待发边沿投递这次完成。
        const lifecycle = sourceLifecyclesRef.current?.capture(sourceId)
        if (lifecycle != null) {
          const outbox = notificationOutboxRef.current
          for (const sessionId of outbox.completionSessions(sourceId, lifecycle.fingerprint)) {
            const row = snapshot.rows[sessionId]
            if (row?.completedAtSource !== 'observed' || row.completedAt === null) continue
            const watermark = completionWatermark(row)
            if (watermark === undefined) continue
            const seq = row.lastTurnEnd?.seq
            const completionSeq = typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined
            const observed = {
              watermark,
              ...(completionSeq === undefined ? {} : { completionSeq }),
              hostUpdatedAt: row.updatedAt,
            }
            if (outbox.associateCompletion(sourceId, lifecycle.fingerprint, sessionId, observed)) {
              pendingSessions ??= new Set()
              pendingSessions.add(sessionId)
            }
          }
        }
      }
      // 同一观测组装缝：facts 候选（observed + 播种 + 水位严格前进）与壳行 goal 的结算都在
      // reconcile 里裁决——接线层不再有第二 planner。
      reconcileCompletions(sourceId, pendingSessions)
      // 同一同步单元里步进修正臂：无 ctx 来源没有桥报告驱动这一步，facts 到达就是它的
      // "报告到达"。顺序在 reconcile 之后（判定读取 factsStore 已写完）。
      stepCompletionArmFor(sourceId)
    },
    [reconcileCompletions, stepCompletionArmFor, factsStore, notificationOutboxRef, sourceLifecyclesRef],
  )

  /**
   * facts 快照的**唯一入口**（gateway 订阅 / 无壳观察者 / dropSession 共用）：登记最新快照 +
   * 经本来源闸请求应用。never-throw 与重入语义都在闸内（runApplyRef）——listener 因此
   * 不可能把异常抛进 session-facts-source / source-mux-facts 的 emit 环（SSE/WS 泵不被
   * listener 打死，也无法逃成 unhandled rejection）。
   */
  const applySessionFacts = useCallback(
    (sourceId: string, snapshot: SessionFactsSnapshot | undefined): void => {
      pendingFacts.set(sourceId, snapshot)
      applyPoolRef.current?.request(sourceId)
    },
    [pendingFacts],
  )

  /**
   * 来源撤回（唯一实体，按 provenance 分域；C1）：
   *
   * `'all'`（缺省；gateway facts 源退役 / 无壳观察者换代 / aggregate notReady 删 runtime）：
   * 事实载体换代——删 running 边沿记忆与整份观测状态、撤回通知账本易失轨；修正臂按
   * 设计冻结（不误清）。没有它，新化身会继承旧化身的边沿记忆 ⇒ 假完成点（INV-7）。
   *
   * `'shell'`（桥面 `report === undefined`；facts 载体未换代）：**只清壳轨**——
   * 观测层的 `shellSeeded` 复位与每会话壳位清空（{@link withdrawShellTrack}）。facts 轨
   * （factsSeeded / factsWatermark / factsReseedPending）与修正臂记忆 `prevRunning` 原样
   * 保留：窗口内到达的 observed 完成必须是「已播种 + 水位严格前进」⇒ 恰好通知一次
   * （清掉 facts 轨会让恢复批变成 G2 播种批，把窗口内真完成吸收进水位，通知与蓝点两面
   * 都丢——C1 回归）；保留 prevRunning 让虚拟接管按 facts 逐行边沿武装蓝点。
   *
   * **账本刻意不动**：armed / armedFloor / settleFence / pending 是**跨通道**的去重与结算
   * 守卫——armed 同时由 facts 候选消费写入（I2），settleFence 正是「无水位壳 emit 后
   * facts 追平同一完成」的一次性围栏（B3-2/COR-1），pending 是被目标压制的待结算完成。
   * 它们没有「纯壳轨」子集：清任何一个都会让同一完成在窗口内被二次通知；壳轨的遗忘已由
   * shellSeeded 复位精确表达（恢复后首份壳报只播种），无需再动账本。
   */
  const withdrawSource = useCallback(
    (sourceId: string, scope: WithdrawScope = 'all'): void => {
      if (scope === 'shell') {
        const state = completionObservationRef.current.get(sourceId)
        if (state !== undefined) withdrawShellTrack(state)
        stepCompletionArmFor(sourceId)
        return
      }
      delete prevRunningRef.current[sourceId]
      completionObservationRef.current.delete(sourceId)
      // 撤回即作废待排空 facts：否则闸活跃期内登记的快照会在 dropSession 之后跑，
      // 把已删来源的 facts 行复活。
      pendingFacts.forget(sourceId)
      applyPoolRef.current?.forget(sourceId)
      completeLedgerRef.current.withdraw(sourceId)
      persistCompletionLedger(true)
      stepCompletionArmFor(sourceId)
    },
    [
      pendingFacts,
      persistCompletionLedger,
      stepCompletionArmFor,
      completeLedgerRef,
      completionObservationRef,
      prevRunningRef,
    ],
  )

  /**
   * 打开意图变化 = 无壳来源的"已读"边沿：立即步进一次（点开即消点；即便该来源的壳 boot
   * 失败、永不出现官方 current）。**openIntents 里每个来源**都要步进——非 painted 来源
   * 点开 + 壳 boot 失败时也必须消点（W14）；painted 来源照旧（有壳读清由官方 current
   * 负责）。该输入对 factsOnly=false 不参与任何规则（步进本身幂等）。
   */
  useEffect(() => {
    const touched = new Set(Object.keys(openIntents))
    const painted = viewStore.getSnapshot().painted
    if (painted !== undefined) touched.add(painted)
    for (const sourceId of touched) stepCompletionArmFor(sourceId)
  }, [openIntents, stepCompletionArmFor, viewStore])

  // Returning to the foreground acknowledges the one session being read (design 06 §4.2).
  // Facts reports still own running memory and list retirement.
  useEffect(() => {
    return subscribePageForeground(foreground => {
      if (!foreground) return
      const painted = viewStore.getSnapshot().painted
      if (painted === undefined || (painted !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(painted))) return
      factsStepGuard.guard(painted, 'completion-arm', () => {
        clearAttendedSessionArm(completedStore, painted, factsStore.getSnapshot(), openIntentsRef.current[painted])
      })
    })
  }, [completedStore, factsStore, factsStepGuard, viewStore, liveServerIdsRef])

  return {
    schedulePersistNotifications,
    stepCompletionArmFor,
    emitSessionNotification,
    applySessionFacts,
    persistCompletionLedger,
    notificationImmediateSave,
    guardStep: factsStepGuard,
    withdrawSource,
  }
}
