import { BoundedAckDeliveryQueue, BoundedVscodeIntentQueue } from './deep-link.ts'
import type { AckDelivery, VscodeLaunchRequest } from './deep-link.ts'
import { IPC_CHANNELS } from './ipc-events.ts'
import { MAX_PENDING_NOTIFICATION_OPENS } from './notifications.ts'
import type { NotificationOpenIntent, NotificationSourceToken } from './notifications.ts'
import type { HostEdges } from './host-edges.ts'

type RendererIntent = VscodeLaunchRequest & { sourceId: string; sourceFingerprint: string; sourceGeneration: number }
export type DeliveryResult = 'queued' | 'retryable' | 'permanent'
type DeliveryEdges = Pick<
  HostEdges,
  'rendererPush' | 'mainWindowAlive' | 'webViewLoading' | 'webViewContentAlive' | 'rendererPushResult'
>

/** One owner for both ACK queues, readiness and the latest unreported resume. */
export function createRendererDelivery(owns: (token: NotificationSourceToken) => boolean, quitting: () => boolean) {
  const notifications = new BoundedAckDeliveryQueue<NotificationOpenIntent>(MAX_PENDING_NOTIFICATION_OPENS)
  const intents = new BoundedAckDeliveryQueue<RendererIntent>(64, intent => BoundedVscodeIntentQueue.key(intent))
  let edges: DeliveryEdges | null = null
  let notificationReady = false
  let intentReady = false
  let generation = 0
  let drainingNotifications = false
  let drainingIntents = false
  let redrainNotifications = false
  let redrainIntents = false
  let lastResume: number | null = null

  const available = () =>
    edges !== null && edges.mainWindowAlive() && !edges.webViewLoading() && edges.webViewContentAlive()
  const rendererPush = (channel: string, payload: unknown): DeliveryResult => {
    if (!available() || edges === null) return 'retryable'
    try {
      return (
        edges.rendererPushResult?.(channel, payload) ?? (edges.rendererPush(channel, payload) ? 'queued' : 'retryable')
      )
    } catch {
      return 'retryable'
    }
  }
  function drainQueue<T extends object>(
    queue: BoundedAckDeliveryQueue<T>,
    ready: () => boolean,
    send: (item: AckDelivery<T>) => DeliveryResult,
  ): boolean {
    const started = generation
    while (!quitting() && ready() && available() && generation === started) {
      const item = queue.shift()
      if (item === null) return true
      const result = send(item)
      if (result === 'retryable') {
        queue.rollback(item)
        return false
      }
      if (result === 'permanent') queue.acknowledge(item.deliveryId, item.attempt)
    }
    return generation === started && ready() && !quitting()
  }
  function drainNotifications(): boolean {
    if (drainingNotifications) {
      redrainNotifications = true
      return true
    }
    drainingNotifications = true
    try {
      return drainQueue(
        notifications,
        () => notificationReady,
        item =>
          rendererPush(IPC_CHANNELS.NOTIFICATION_OPEN, {
            sourceId: item.payload.sourceId,
            sourceFingerprint: item.payload.sourceFingerprint,
            sessionId: item.payload.sessionId,
            deliveryId: item.deliveryId,
            attempt: item.attempt,
          }),
      )
    } finally {
      drainingNotifications = false
      if (redrainNotifications) {
        redrainNotifications = false
        queueMicrotask(() => {
          drainNotifications()
        })
      }
    }
  }
  function drainIntents(): boolean {
    if (drainingIntents) {
      redrainIntents = true
      return true
    }
    drainingIntents = true
    try {
      return drainQueue(
        intents,
        () => intentReady,
        item =>
          rendererPush(IPC_CHANNELS.DEEP_LINK_INTENT, {
            instanceId: item.payload.instanceId,
            path: item.payload.path,
            sourceFingerprint: item.payload.sourceFingerprint,
            deliveryId: item.deliveryId,
            attempt: item.attempt,
          }),
      )
    } finally {
      drainingIntents = false
      if (redrainIntents) {
        redrainIntents = false
        queueMicrotask(() => {
          drainIntents()
        })
      }
    }
  }
  function retry(): void {
    if (quitting()) return
    if (lastResume !== null && available()) {
      const timestamp = lastResume
      const result = rendererPush(IPC_CHANNELS.SYSTEM_RESUME, { timestamp })
      if (result !== 'retryable' && lastResume === timestamp) lastResume = null
    }
    drainNotifications()
    drainIntents()
  }
  return {
    configure(value: DeliveryEdges) {
      edges = value
      retry()
    },
    retry,
    resume(timestamp: number) {
      lastResume = timestamp
      retry()
    },
    enqueueNotification(source: NotificationSourceToken, sessionId: string) {
      if (quitting() || !owns(source)) return
      const queued = notifications.enqueue({
        sourceId: source.sourceId,
        sourceFingerprint: source.fingerprint,
        sourceGeneration: source.generation,
        sessionId,
      })
      if (!queued.accepted) console.warn('[dsh-chamber] 通知打开队列已满，拒绝新事件')
      else if (queued.dropped !== null) console.warn('[dsh-chamber] 通知打开队列已满，丢弃最旧待发事件')
      drainNotifications()
    },
    enqueueIntent(intent: VscodeLaunchRequest, source: NotificationSourceToken) {
      if (!owns(source)) return
      const queued = intents.enqueue({
        ...intent,
        sourceId: source.sourceId,
        sourceFingerprint: source.fingerprint,
        sourceGeneration: source.generation,
      })
      if (!queued.accepted && queued.reason === 'saturated')
        console.warn('[dsh-chamber] renderer 深链队列已满，拒绝新事件')
      else if (queued.accepted && queued.dropped !== null)
        console.warn('[dsh-chamber] renderer 深链队列已满，丢弃最旧待发事件')
      drainIntents()
    },
    notificationReady() {
      notificationReady = true
      return drainNotifications()
    },
    intentReady() {
      intentReady = true
      return drainIntents()
    },
    notificationAck(id: number, attempt: number) {
      return notifications.acknowledge(id, attempt)
    },
    intentAck(id: number, attempt: number) {
      return intents.acknowledge(id, attempt)
    },
    reset() {
      generation += 1
      notificationReady = false
      intentReady = false
      notifications.requeueInFlight()
      intents.requeueInFlight()
    },
    retireSources(ids: readonly string[]) {
      const retired = new Set(ids)
      notifications.discardWhere(x => retired.has(x.sourceId))
      intents.discardWhere(x => retired.has(x.sourceId))
    },
  }
}
