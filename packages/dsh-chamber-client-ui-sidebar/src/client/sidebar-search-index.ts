import {
  sessionSearchIndex,
  matchSessionMetadata,
  type SearchSummary,
  type SidebarIndex,
} from '@deepseek-ai/dsh-client-ui-workspace/src/client/tree.ts'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import type { ArchivedFilter } from '@dsh-chamber/dsh-chamber-client-core/derive'
import type { ProjectedRowHit } from './server-section-model.ts'

/** One source projection supplies both row targets and the official metadata index.
 * A session can appear in several groups. The first visible row owns its label and actions.
 * Sessions being permanently deleted are hidden from search until the aggregate republishes. */
export function indexSearchRows(
  workspaces: ChamberServerAggregate['workspaces'],
  filter: ArchivedFilter,
  deletingSessionIds: readonly string[],
  previous?: SidebarIndex,
) {
  const rows = new Map<string, ProjectedRowHit>()
  const ids: string[] = []
  const byId: Record<string, SearchSummary> = Object.create(null)
  const archived: string[] = []
  const groups = workspaces.map(workspace => {
    const sessionIds: string[] = []
    for (const session of workspace.sessions) {
      const { id } = session
      if (session.blank || rows.has(id)) continue
      rows.set(id, { session, workspace })
      ids.push(id)
      sessionIds.push(id)
      if (session.archived) archived.push(id)
      byId[id] = {
        id,
        title: session.displayTitle || session.title,
        blank: false,
        updatedAt: session.updatedAt ?? 0,
        retainedBy: {},
      }
    }
    return { title: workspace.title, sessionIds }
  })
  const index = sessionSearchIndex({ ids, byId }, groups, archived, filter, deletingSessionIds, previous)
  return { rows, index }
}

function hit({ id }: SearchSummary) {
  return { sessionId: id, snippet: '' }
}

/** Exact words and phrases lead. Host-ranked content precedes partial and fuzzy title hits. */
export function matchSearchRows(index: SidebarIndex, query: string) {
  const match = matchSessionMetadata(index, query)
  return { leading: match?.literal.map(hit) ?? [], trailing: match ? [...match.partial, ...match.fuzzy].map(hit) : [] }
}
