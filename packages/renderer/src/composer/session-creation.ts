import { sessionCreateStarted } from '@dsh-chamber/dsh-chamber-client-core/session-mutations'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import { prepareSessionCreateGraph } from '../shell.ts'

/** Preload the graph without booting a shell before the host returns the session ID. */
export function subscribeSessionCreation(
  readyAggregateSourcesRef: { current: Set<string> },
  sourceLifecyclesRef: { current: SourceOwnershipRegistry | null },
): () => void {
  return sessionCreateStarted.subscribe((sourceId, fingerprint) => {
    if (!readyAggregateSourcesRef.current.has(sourceId)) return
    const owners = sourceLifecyclesRef.current
    if (!owners) return
    const owner = owners.capture(sourceId)
    if (!owner || (fingerprint !== undefined && owner.fingerprint !== fingerprint)) return
    prepareSessionCreateGraph(
      sourceId,
      owner.fingerprint,
      () => owners.owns(owner) && readyAggregateSourcesRef.current.has(sourceId),
    )
  })
}
