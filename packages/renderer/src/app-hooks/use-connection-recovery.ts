import { useEffect } from 'react'
import { observeConversationRecovery } from '../conversation-recovery-timing.ts'
import { observeReturnInteraction } from '../return-interaction-timing.ts'
import type { FactsStore } from '../host/facts-store.ts'
import type { RemotesStore } from '../host/remotes-store.ts'
import type { ViewStore } from '../host/view-store.ts'

import { observeSourceRecovery, type RefreshStatus } from '../source-recovery.ts'

export function useConnectionRecovery(
  view: ViewStore,
  remotes: RemotesStore,
  facts: FactsStore,
  bridgeReady: boolean,
  refreshStatus: RefreshStatus,
  refreshRoster: () => Promise<boolean>,
): void {
  useEffect(() => {
    const stopTiming = observeConversationRecovery(view, remotes, facts)
    const stopReturn = observeReturnInteraction(view)
    return () => {
      stopReturn()
      stopTiming()
    }
  }, [view, remotes, facts])
  useEffect(() => {
    const ssh = window.dshChamber?.desktopSsh
    if (!bridgeReady || !ssh) return
    return observeSourceRecovery(view, remotes, ssh, refreshStatus, refreshRoster)
  }, [view, remotes, bridgeReady, refreshStatus, refreshRoster])
}
