/** Explicit user selection only. The official Workspace service owns cancellation,
 * subtree membership, storage, navigation and deletion notifications. */
import { deletionOwner } from './workspace-archive.ts'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'

type Owner = NonNullable<ReturnType<typeof deletionOwner>>
type Outcome = 'deleted' | 'busy' | 'failed' | 'unknown' | 'changed'

export async function deleteSelection(owner: Owner, ids: readonly string[], archivedOnly: boolean) {
  const release = owner.retain()
  try {
    return await dispatchSelection(owner, ids, archivedOnly)
  } finally {
    release()
  }
}

async function dispatchSelection(owner: Owner, ids: readonly string[], archivedOnly: boolean) {
  const results = new Map<string, Outcome>()
  const removed = new Set<string>()
  let attempted = false
  for (const id of new Set(ids)) {
    if (removed.has(id)) {
      results.set(id, 'deleted')
      continue
    }
    if (!owner.allowed(id, archivedOnly)) {
      results.set(id, 'changed')
      continue
    }
    let gone: readonly string[] = []
    try {
      attempted = true
      const reply = await owner.remove(id)
      if (Array.isArray(reply) && reply.every(value => typeof value === 'string') && reply.includes(id)) {
        gone = reply
        results.set(id, 'deleted')
      } else results.set(id, 'unknown')
    } catch (error) {
      const code = (error as { rpcError?: { code?: unknown } } | null)?.rpcError?.code
      if (code === 'session/not-found') {
        gone = [id]
        results.set(id, 'deleted')
      } else if (code === 'workspace/session-delete-busy') results.set(id, 'busy')
      // The gateway folds lost replies and client aborts into structured RPC errors.
      else if (
        typeof code !== 'string' ||
        ['gateway/internal', 'gateway/carrier-lost', 'gateway/cancelled'].includes(code)
      )
        results.set(id, 'unknown')
      else results.set(id, 'failed')
    }
    for (const member of gone) removed.add(member)
  }
  if (attempted)
    owner.publish(
      [...removed],
      [...results.values()].some(result => result === 'unknown' || result === 'failed'),
    )
  return results
}

export function sessionDeleteRequest(source: ChamberServerAggregate, id: string, title: string) {
  const owner = deletionOwner(source)
  if (!owner?.allowed(id, false)) return
  return {
    kind: 'deleteSession' as const,
    sourceId: source.id,
    sourceFingerprint: source.sourceFingerprint,
    sourceLabel: source.label,
    title,
    confirm: async () => (await deleteSelection(owner, [id], false)).get(id) ?? 'unknown',
  }
}

export type SessionDeleteRequest = NonNullable<ReturnType<typeof sessionDeleteRequest>>

export const deletionMessages = {
  changed: 'toast.deletionChanged',
  failed: 'toast.deletionFailed',
  unknown: 'toast.deletionUnknown',
  busy: 'toast.deletionBusy',
} as const
