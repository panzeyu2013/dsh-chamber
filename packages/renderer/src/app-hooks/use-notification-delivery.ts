import { useCallback, useEffect, useRef } from 'react'
import type { InstanceAggregate } from '@dsh-chamber/dsh-chamber-client-core'
import type { ViewStore } from '../host/view-store.ts'
import type { FactsStore } from '../host/facts-store.ts'
import type { CompleteLedger } from '../complete-ledger.ts'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import { frameText, readDocumentLocale } from '../locales.ts'
import { notificationIdentityOf } from '../notifications/identity.ts'
import { notificationLedger, publishNotificationInstrument } from '../notifications/ledger.ts'
import type { DeliveryOutcome, NotificationOutbox, PendingNotification } from '../notifications/outbox.ts'
import type { NotificationTitleId } from '../notifications/projection.ts'
import { currentPageForeground } from '../page-attention.ts'

const MAX_NATIVE_NOTIFICATIONS_IN_FLIGHT = 2
/**
 * 通知组装请求（唯一组装点 emitSessionNotification 的入参）：watermark 是 host 域内容
 * 水位，进 renderer 身份键（主进程 claim 键的第五元组）；runId 是运行身份（facts 入口
 * 与 reconcile 出口带上）；origin 是收敛器诊断；title 是标题身份（goal-completed /
 * goal-blocked / goal-stopped 各有独立 locale 键，缺省 = 会话已完成）；pendingAge 是
 * pending 存续毫秒诊断；hostObservedAt 是该边沿观测到的 host updatedAt（outbox 的
 * 跨通道关联锚点，facts 入口 = row.updatedAt）。
 */
export type SessionNotificationRequest = {
  sourceId: string
  sourceFingerprint: string
  sessionId: string
  kind: 'complete' | 'ask' | 'request'
  watermark?: number
  completionSeq?: number
  /** 运行身份：facts / reconcile 入口带上；壳边沿缺省时由 outbox 解析。 */
  runId?: string
  title?: NotificationTitleId
  origin?: string
  pendingAge?: number
  hostObservedAt?: number
}

/** outbox 行在运行时携带的瞬时诊断/文案字段（类型面之外，随行 JSON 往返）。 */
type QueuedNotification = PendingNotification & {
  readonly title?: NotificationTitleId
  readonly origin?: string
  readonly pendingAge?: number
}

interface DeliveryDeps {
  aggregates: Record<string, InstanceAggregate>
  serverLabels: Record<string, string>
  viewStore: ViewStore
  factsStore: FactsStore
  completeLedgerRef: { current: CompleteLedger }
  notificationOutboxRef: { current: NotificationOutbox }
  sourceLifecyclesRef: { current: SourceOwnershipRegistry | null }
}

export function useNotificationDelivery(
  {
    aggregates,
    serverLabels,
    viewStore,
    factsStore,
    completeLedgerRef,
    notificationOutboxRef,
    sourceLifecyclesRef,
  }: DeliveryDeps,
  schedulePersistNotifications: () => void,
) {
  // Native delivery reads the latest source and session labels.
  const aggregatesRef = useRef(aggregates)
  aggregatesRef.current = aggregates
  const serverLabelsRef = useRef(serverLabels)
  serverLabelsRef.current = serverLabels
  const pumpNotificationsRef = useRef<() => void>(() => {})
  const notificationRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nativeInFlightRef = useRef(0)
  const pumpScheduledRef = useRef(false)
  const pumpAliveRef = useRef(true)
  const scheduleNotificationPump = useCallback((): void => {
    if (pumpScheduledRef.current) return
    pumpScheduledRef.current = true
    queueMicrotask(() => {
      pumpScheduledRef.current = false
      pumpNotificationsRef.current()
    })
  }, [])
  useEffect(() => {
    pumpAliveRef.current = true
    return () => {
      pumpAliveRef.current = false
      if (notificationRetryTimerRef.current !== null) clearTimeout(notificationRetryTimerRef.current)
    }
  }, [])

  /** One native call site. The outbox owns the event until an honest host result arrives. */
  const sendPending = (entry: QueuedNotification): boolean => {
    const lifecycle = sourceLifecyclesRef.current?.capture(entry.sourceId)
    if (lifecycle === null || lifecycle === undefined) return false
    if (lifecycle.fingerprint !== entry.sourceFingerprint) {
      notificationOutboxRef.current.forget(entry.key)
      return true
    }
    const attempt = notificationOutboxRef.current.begin(entry.key)
    if (attempt === null) return true
    nativeInFlightRef.current += 1
    // Suppress only a visible session using the shared attention predicate.
    const requireHidden =
      viewStore.getSnapshot().painted === entry.sourceId &&
      factsStore.getSnapshot().runtime[entry.sourceId]?.current === entry.sessionId &&
      currentPageForeground()
    const ledgerBase = {
      at: Date.now(),
      sourceId: entry.sourceId,
      sessionId: entry.sessionId,
      kind: entry.kind,
      ...(entry.watermark === undefined ? {} : { watermark: entry.watermark }),
      requireHidden,
      // 收敛器诊断随主进程回执入账（held/flushed 的来源与暂存时长可直接回读）。
      ...(entry.origin === undefined ? {} : { origin: entry.origin }),
      ...(entry.pendingAge === undefined ? {} : { pendingAge: entry.pendingAge }),
    } as const
    /** W2 身份诊断：本条 complete 回执所用的身份与来源（无回执载荷时 undefined）。 */
    let identityDiagnostic: { runId: string; source: string } | undefined
    const settle = (outcome: DeliveryOutcome, error?: string): void => {
      nativeInFlightRef.current -= 1
      scheduleNotificationPump()
      const result = notificationOutboxRef.current.settle(attempt, outcome)
      if (!result.accepted) return
      const delivered = result.delivered
      if (delivered?.kind === 'complete') {
        // Record the host run identity once it is known.
        const diagnosed = notificationIdentityOf({
          sourceFingerprint: delivered.sourceFingerprint,
          sessionId: delivered.sessionId,
          ...(delivered.completionSeq === undefined ? {} : { completionSeq: delivered.completionSeq }),
          ...(delivered.watermark === undefined ? {} : { watermark: delivered.watermark }),
        })
        // Association can add a host watermark after the delivery key was minted.
        identityDiagnostic = diagnosed
        const identity =
          delivered.watermark === undefined && delivered.completionSeq === undefined ? undefined : diagnosed.runId
        if (identity === undefined) {
          completeLedgerRef.current.markRuntimeSettled(
            delivered.sourceId,
            delivered.sessionId,
            delivered.hostObservedAt,
          )
        } else {
          completeLedgerRef.current.setNotifiedRun(delivered.sourceId, delivered.sessionId, identity)
          schedulePersistNotifications()
        }
      }
      notificationLedger.record({
        ...ledgerBase,
        decision: outcome === 'shown' ? 'sent' : outcome === 'suppressed' ? 'suppressed' : 'skipped',
        ...(error === undefined ? {} : { error }),
        ...(identityDiagnostic === undefined
          ? {}
          : { identity: identityDiagnostic.runId, identitySource: identityDiagnostic.source }),
      })
      publishNotificationInstrument()
    }
    const bridge = window.dshChamber?.notifications
    if (bridge === undefined) {
      settle('retryable', 'no-notification-bridge')
      return true
    }
    try {
      const copyLocale = readDocumentLocale()
      const label = serverLabelsRef.current[entry.sourceId] ?? entry.sourceId
      const aggregate = aggregatesRef.current[entry.sourceId]
      const sessionTitle = (sessionId: string): string => {
        const row = aggregate?.sessions.find(session => session.sessionId === sessionId)
        const display = row?.displayTitle
        if (display !== undefined && display !== '') return display
        if (row?.title !== undefined && row.title !== '') return row.title
        return frameText(copyLocale, 'session.untitled')
      }
      const completeTitle =
        entry.title === 'goal-completed'
          ? frameText(copyLocale, 'notification.goalCompleted')
          : entry.title === 'goal-blocked'
            ? frameText(copyLocale, 'notification.goalBlocked')
            : entry.title === 'goal-stopped'
              ? frameText(copyLocale, 'notification.goalStopped')
              : frameText(copyLocale, 'notification.sessionComplete')
      const title =
        entry.kind === 'complete'
          ? completeTitle
          : entry.kind === 'ask'
            ? frameText(copyLocale, 'notification.awaitingAnswer')
            : frameText(copyLocale, 'notification.awaitingApproval')
      const native = bridge.notify({
        sourceId: entry.sourceId,
        sourceFingerprint: entry.sourceFingerprint,
        sessionId: entry.sessionId,
        kind: entry.kind,
        title,
        body: label + ' · ' + sessionTitle(entry.sessionId),
        requireHidden,
        eventKey: entry.key,
        ...(entry.watermark === undefined ? {} : { watermark: entry.watermark }),
        ...(entry.origin === undefined ? {} : { origin: entry.origin }),
        ...(entry.pendingAge === undefined ? {} : { pendingAge: entry.pendingAge }),
      })
      // Free the slot on a lost IPC receipt. The host deduplicates retries by eventKey.
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('notification reply deadline')), 60_000)
      })
      void Promise.race([native, deadline])
        .then(
          result => settle(result.outcome, result.error),
          error => settle('retryable', String(error)),
        )
        .finally(() => {
          if (timer !== undefined) clearTimeout(timer)
        })
    } catch (error) {
      settle('retryable', String(error))
    }
    return true
  }

  pumpNotificationsRef.current = (): void => {
    if (!pumpAliveRef.current) return
    if (notificationRetryTimerRef.current !== null) clearTimeout(notificationRetryTimerRef.current)
    notificationRetryTimerRef.current = null
    const waitingForSource = new Set<string>()
    for (const entry of notificationOutboxRef.current.due() as QueuedNotification[]) {
      if (nativeInFlightRef.current >= MAX_NATIVE_NOTIFICATIONS_IN_FLIGHT) return
      if (!sendPending(entry)) waitingForSource.add(entry.key)
    }
    if (nativeInFlightRef.current >= MAX_NATIVE_NOTIFICATIONS_IN_FLIGHT) return
    const nextAt = notificationOutboxRef.current.nextDueAt(waitingForSource)
    if (nextAt !== null) {
      const delay = Math.max(1, nextAt - Date.now())
      notificationRetryTimerRef.current = setTimeout(() => pumpNotificationsRef.current(), delay)
    }
  }
  // Start independently of live events so a reload replays the persisted queue.
  useEffect(() => {
    pumpNotificationsRef.current()
  }, [])

  /** Both runtime and facts edges enter the same durable delivery journal. */
  return useCallback(
    (request: SessionNotificationRequest): boolean => {
      if (request.kind === 'complete' && request.runId !== undefined) {
        // One identity check: this exact run is already accounted for (a sentinel is
        // never equal to a live run id, so a migrated session still emits once).
        if (completeLedgerRef.current.notifiedRun(request.sourceId, request.sessionId) === request.runId) return true
      }
      if (notificationOutboxRef.current.enqueue(request) === null) {
        notificationLedger.record({
          at: Date.now(),
          sourceId: request.sourceId,
          sessionId: request.sessionId,
          kind: request.kind,
          requireHidden: false,
          decision: 'skipped',
          error: 'notification-outbox-full',
        })
        publishNotificationInstrument()
        return false
      }
      scheduleNotificationPump()
      return true
    },
    [scheduleNotificationPump, completeLedgerRef, notificationOutboxRef],
  )
}
