import { deriveServerWorkspaces, type ArchivedFilter } from '@dsh-chamber/dsh-chamber-client-core/derive'
import type { InstanceSnapshot } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import './vendor-register.mjs'

const { indexSearchRows, matchSearchRows } = await import('../../src/client/sidebar-search-index.ts')
export { indexSearchRows, matchSearchRows }

export function searchSnapshot(snapshot: InstanceSnapshot, query: string, filter: ArchivedFilter = 'default') {
  const workspaces = deriveServerWorkspaces(snapshot, 'fixture', '', undefined, 1000, filter)
  const { leading, trailing } = matchSearchRows(
    indexSearchRows(workspaces, filter, snapshot.deletingSessionIds ?? []).index,
    query,
  )
  return [...leading, ...trailing]
}
