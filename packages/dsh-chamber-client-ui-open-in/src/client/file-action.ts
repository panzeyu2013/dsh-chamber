import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { getInstanceClient } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'

export type BeginFileAction = (occurrence?: AbortSignal) => AbortController | undefined

/** Watch only active gestures. A shell can stay mounted while hidden, or be
 * replaced with the same endpoint before its async cleanup has run. */
export function fileActionsForSource(id: string, fingerprint: string, lifetime: AbortSignal): BeginFileAction {
  const liveSource = () =>
    getPaintedSource() === id
      ? chamberBridge
          .getServers()
          .find(
            server =>
              server.id === id &&
              server.sourceFingerprint === fingerprint &&
              server.connected &&
              server.linkUp !== false,
          )
      : undefined
  let source: AbortSignal
  try {
    source = getInstanceClient(id, fingerprint).signal
  } catch {
    return () => undefined
  }
  return occurrence => {
    const server = liveSource()
    if (!server || source.aborted || lifetime.aborted || occurrence?.aborted) return
    const epoch = server.linkEpoch ?? 0
    const action = new AbortController()
    const revoke = () => action.abort()
    const check = () => {
      const current = liveSource()
      if (!current || (current.linkEpoch ?? 0) !== epoch) revoke()
    }
    const offPaint = subscribePaintedSource(check)
    const offServers = chamberBridge.subscribe(check)
    const parents = occurrence ? [source, lifetime, occurrence] : [source, lifetime]
    for (const parent of parents) parent.addEventListener('abort', revoke, { once: true })
    action.signal.addEventListener(
      'abort',
      () => {
        offPaint()
        offServers()
        for (const parent of parents) parent.removeEventListener('abort', revoke)
      },
      { once: true },
    )
    return action
  }
}
