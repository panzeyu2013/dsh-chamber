import { useEffect, useRef } from 'react'
import { configurePageChannelLink, linkEpochOf, linkReady } from '@dsh-chamber/dsh-chamber-client-core'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { usePageChannelLinkNotify } from './use-page-channel-link-notify.ts'
import type { createViewStore } from '../host/view-store.ts'
import { isServiceableLocalStatus, rawInstanceIdFromSourceId } from '../transport-source.ts'
import type { PageChannelLinkNotifyInputs } from './use-page-channel-link-notify.ts'

export function usePageChannelLink({
  remotesStore,
  viewStore,
  remoteStatus,
  health,
}: Pick<PageChannelLinkNotifyInputs, 'remotesStore' | 'remoteStatus' | 'health'> & {
  viewStore: ReturnType<typeof createViewStore>
}) {
  // Page-channel source-link selector: a subscription must not burn its 3/5/10/20/30s
  // ladder while the transport is down; a link epoch clears the ladder and
  // re-subscribes immediately. The actual writer is the desktop status projection.
  const pageChannelLinkListenersRef = useRef(new Set<(sourceId: string) => void>())
  const localLinkEpochRef = useRef(0)
  /** The epoch the page channel was last told about (local source). */
  const localNotifiedEpochRef = useRef(-1)
  const localReadyRef = useRef(false)
  const healthRef = useRef(health)
  useEffect(() => {
    healthRef.current = health
  }, [health])
  useEffect(() => {
    const listeners = pageChannelLinkListenersRef.current
    const link = {
      focus: viewStore,
      ready(sourceId: string): boolean {
        // `rawInstanceIdFromSourceId('local')` is null by contract: check the local
        // id BEFORE the null fallback, or this branch is unreachable and a local
        // dsh restart never parks/releases its page subscriptions.
        // A serving local dsh includes `degraded` (design 02 §3.5); the predicate is the
        // control-plane's table, re-exported by transport-source.ts.
        if (sourceId === LOCAL_INSTANCE_ID) return isServiceableLocalStatus(healthRef.current?.dsh?.status)
        const rawId = rawInstanceIdFromSourceId(sourceId)
        if (rawId === null) return true
        // ONE owner for the projection reading (client-core/link-projection):
        // ready = phase ready && link.state !== 'down' (suspect forwards).
        return linkReady(remotesStore.getSnapshot().status[rawId])
      },
      epoch(sourceId: string): number {
        if (sourceId === LOCAL_INSTANCE_ID) return localLinkEpochRef.current
        const rawId = rawInstanceIdFromSourceId(sourceId)
        if (rawId === null) return 0
        return linkEpochOf(remotesStore.getSnapshot().status[rawId])
      },
      subscribe(listener: (sourceId: string) => void): () => void {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    configurePageChannelLink(link)
    return () => {
      configurePageChannelLink(null)
    }
  }, [remotesStore, viewStore])
  // Reference-diff the status map: one instance's health push must reconcile only
  // that source, not every subscription of every source (O(N×S) per push).
  const notifiedStatusRef = useRef<Record<string, unknown>>({})
  usePageChannelLinkNotify({
    notifiedStatusRef,
    remotesStore,
    pageChannelLinkListenersRef,
    remoteStatus,
    health,
    localReadyRef,
    localLinkEpochRef,
    localNotifiedEpochRef,
  })
}
