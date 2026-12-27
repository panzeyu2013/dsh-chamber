import { useEffect, useEffectEvent } from 'react'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { bindDeliveryReadiness } from '../delivery-readiness.ts'
import {
  classifyRosterGatedSource,
  enqueueBoundedRosterIntent,
  type SourceOwnershipRegistry,
  subscribeRosterBeforeRefresh,
} from '../deep-link-activation.ts'
import type { useAppRegistry } from './use-app-registry.ts'
import type { useRemoteRefresh } from './use-remote-refresh.ts'
import { type NotificationOpenDelivery as ReplayNotificationOpenDelivery } from './use-notification-open-replay.ts'
import type { useDeliveryAcks } from './use-delivery-acks.ts'
import { MAX_PENDING_ROSTER_NOTIFICATION_OPENS } from '../host/budgets.ts'
import { remoteRetiredSourceIds, matchingRetiredSources } from '../aggregate-refresh.ts'
type NotificationOpenDelivery = ReplayNotificationOpenDelivery

type SubscriptionInputs = Pick<ReturnType<typeof useAppRegistry>, 'remotesStore' | 'rosterGate'> &
  Pick<ReturnType<typeof useDeliveryAcks>, 'acknowledgeNotificationOpen' | 'reportNotificationAckFailure'> & {
    sshBridgeReady: boolean
    liveServerIdsRef: { current: Set<string> }
    pendingRosterNotificationOpensRef: { current: NotificationOpenDelivery[] }
    sourceLifecyclesRef: { current: SourceOwnershipRegistry | null }
    retireSources: (sourceIds: ReadonlySet<string>) => void
    invalidateRemoteRoster: ReturnType<typeof useRemoteRefresh>['invalidateRemoteRoster']
    onOpen: (open: NotificationOpenDelivery) => void
  }

export function useDesktopSubscriptions({
  sshBridgeReady,
  remotesStore,
  rosterGate,
  liveServerIdsRef,
  pendingRosterNotificationOpensRef,
  sourceLifecyclesRef,
  retireSources,
  invalidateRemoteRoster,
  acknowledgeNotificationOpen,
  reportNotificationAckFailure,
  onOpen,
}: SubscriptionInputs) {
  const deliverLiveOpen = useEffectEvent(onOpen)
  useEffect(() => {
    if (!sshBridgeReady) return
    const ssh = window.dshChamber?.desktopSsh
    if (ssh === undefined) return
    const unsubscribe = ssh.onStatusChanged(payload => {
      remotesStore.receiveStatus({
        id: payload.id,
        projection: payload.status,
        push: true,
        live: liveServerIdsRef.current,
        ownerHeld: true,
      })
    })
    // Invalidate synchronously. The gate's acquisition effect owns the first
    // read and bounded retries for each generation, including sidecar swaps.
    // Listener-before-snapshot closes the bridge-hydration lost-update window: a registry mutation
    // cannot land between a successful initial instances_get and the onInstancesChanged subscription.
    const unsubscribeInstances = subscribeRosterBeforeRefresh(
      listener =>
        ssh.onInstancesChanged(({ retiredIds, retiredSources }) => {
          // The trusted desktop delta is the only observation that survives two overlapping pulls both
          // seeing the final same-id re-add; retirement must precede invalidating/refreshing the roster.
          retireSources(
            retiredSources === undefined
              ? remoteRetiredSourceIds(retiredIds)
              : matchingRetiredSources(
                  retiredSources,
                  sourceId => sourceLifecyclesRef.current!.capture(sourceId)?.fingerprint,
                ),
          )
          listener()
        }),
      invalidateRemoteRoster,
    )
    rosterGate.setListenerReady(true)
    // Remote controllers re-read the network gate on wake. Only an offline wait needs
    // releasing; each carrier owns its existing handshake, loss detection and retry timer.
    const unsubscribeResume = window.dshChamber?.systemResume?.onResume(() => {
      window.dispatchEvent(new Event('dsh-chamber:system-resume'))
    })
    const notifications = window.dshChamber?.notifications
    const unsubscribeNotifications = notifications?.onOpen(open => {
      const { sourceId } = open
      const classification = classifyRosterGatedSource(sourceId, rosterGate.isSettled(), liveServerIdsRef.current)
      // A successful roster pull updates the imperative authority ref before React commits the replay
      // effect; keep a later remote click behind already-held payloads during that window (local stays immediate).
      if (
        classification === 'hold' ||
        (sourceId !== LOCAL_INSTANCE_ID && pendingRosterNotificationOpensRef.current.length > 0)
      ) {
        const queued = enqueueBoundedRosterIntent(
          pendingRosterNotificationOpensRef.current,
          open,
          MAX_PENDING_ROSTER_NOTIFICATION_OPENS,
        )
        pendingRosterNotificationOpensRef.current = queued.pending
        if (queued.dropped !== null) {
          console.warn(
            `[notifications] roster pending queue full; dropped oldest open (${queued.dropped.sourceId}/${queued.dropped.sessionId})`,
          )
          void acknowledgeNotificationOpen(queued.dropped).catch(error => {
            reportNotificationAckFailure(queued.dropped!, error)
          })
        }
        return
      }
      if (classification === 'missing') {
        console.warn(`[notifications] ignored source absent from the authoritative roster: ${sourceId}`)
        void acknowledgeNotificationOpen(open).catch(error => {
          reportNotificationAckFailure(open, error)
        })
        return
      }
      deliverLiveOpen(open)
    })
    const stopNotificationReady =
      unsubscribeNotifications && notifications?.ready
        ? bindDeliveryReadiness(window, 'notifications', () => notifications.ready())
        : undefined
    window.addEventListener('dsh-chamber:sidecar-ready', invalidateRemoteRoster)
    return () => {
      window.removeEventListener('dsh-chamber:sidecar-ready', invalidateRemoteRoster)
      rosterGate.setListenerReady(false)
      stopNotificationReady?.()
      unsubscribe()
      unsubscribeInstances()
      unsubscribeResume?.()
      unsubscribeNotifications?.()
    }
  }, [
    sshBridgeReady,
    acknowledgeNotificationOpen,
    invalidateRemoteRoster,
    reportNotificationAckFailure,
    remotesStore,
    retireSources,
    rosterGate,
    liveServerIdsRef,
    sourceLifecyclesRef,
    pendingRosterNotificationOpensRef,
  ])
}
