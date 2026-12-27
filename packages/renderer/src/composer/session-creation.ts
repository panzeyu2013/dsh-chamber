import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { sessionCreateStarted, sessionCreateEnded } from '@dsh-chamber/dsh-chamber-client-core/session-mutations'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import { prepareSessionCreateGraph } from '../shell.ts'
import { newSessionDraft } from './new-session-draft.ts'

/** No speculative shell boot: overlap only the plugin graph read and local typing. */
export function subscribeSessionCreation(
  readyAggregateSourcesRef: { current: Set<string> },
  sourceLifecyclesRef: { current: SourceOwnershipRegistry | null },
): () => void {
  const finish = sessionCreateEnded.subscribe(newSessionDraft.end)
  const start = sessionCreateStarted.subscribe((sourceId, navigation, workspace, fingerprint, operation) => {
    if (!readyAggregateSourcesRef.current.has(sourceId)) return
    const owners = sourceLifecyclesRef.current
    if (!owners) return
    const owner = owners.capture(sourceId)
    if (!owner || (fingerprint !== undefined && owner.fingerprint !== fingerprint)) return
    if (sourceId !== 'local') {
      const label = chamberBridge.getServers().find(source => source.id === sourceId)?.label ?? sourceId
      newSessionDraft.begin({
        sourceId,
        fingerprint: owner.fingerprint,
        navigation,
        operation,
        owns: () => owners.owns(owner),
        label: `${label} · ${workspace}`,
      })
    }
    prepareSessionCreateGraph(
      sourceId,
      owner.fingerprint,
      () => owners.owns(owner) && readyAggregateSourcesRef.current.has(sourceId),
    )
  })
  return () => {
    start()
    finish()
  }
}
