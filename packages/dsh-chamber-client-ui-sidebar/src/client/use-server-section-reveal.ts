/**
 * P1-3 search reveal wiring, extracted from ServerSection so the file-budgeted
 * section only consumes a hook: page-level reveal -> painted+owning gate ->
 * expand folds -> expose the target to the row window.
 *
 * The reveal itself lives in client-core/search-reveal (separate from
 * SourceSearchState because clearSearch deletes that state). A target missing
 * from the projection is NOT acknowledged immediately: aggregateReady can be a
 * unary fallback and the authoritative baseline may still arrive. A bounded age
 * is the only backstop.
 */
import { useLayoutEffect, useMemo } from 'react'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { updateViewPrefs, type ChamberSidebarViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import { workspaceTreeDepths, workspaceTreeParents } from '@dsh-chamber/dsh-chamber-client-core/workspace-tree'
import { checkoutFamilyMainOf, workspaceFlagOf } from './checkout-row.ts'
import { usePaintedGitFlagsVersion, usePaintedExternalStore, useSidebarPainted } from './sidebar-painted.ts'
import { getSearchReveal, subscribeSearchReveal } from '@dsh-chamber/dsh-chamber-client-core/search-reveal'
import { revealFoldTargets } from './server-section-reveal.ts'

export interface ServerSectionReveal {
  readonly treeDepths: ReadonlyMap<string, number> | undefined
  readonly revealSessionId: string | undefined
  readonly revealFocus: boolean
}

export function useServerSectionReveal(
  server: ChamberServerAggregate,
  groupByMode: string,
  chamberInstanceId: string | undefined,
  viewPrefs: ChamberSidebarViewPrefs,
): ServerSectionReveal {
  const gitFlagsVersion = usePaintedGitFlagsVersion()
  const { treeParents } = useMemo(() => {
    if (groupByMode !== 'workspace-tree') return { gitFlagsVersion, treeParents: undefined }
    const byId = new Map(server.workspaces.map(row => [row.id, row]))
    const treeParents = workspaceTreeParents(
      server.workspaces.map(workspace => ({
        id: workspace.id,
        ...(workspace.path === undefined ? {} : { path: workspace.path }),
        ...(workspace.synthetic === true ? { synthetic: true } : {}),
        ...(workspace.ungrouped === true ? { ungrouped: true } : {}),
      })),
      id => {
        const row = byId.get(id)
        return row === undefined
          ? undefined
          : (checkoutFamilyMainOf(row) ?? workspaceFlagOf(server.id, row)?.mainWorkspaceId)
      },
    )
    return { gitFlagsVersion, treeParents }
  }, [server.workspaces, server.id, groupByMode, gitFlagsVersion])
  const treeDepths = useMemo(
    () => (treeParents === undefined ? undefined : workspaceTreeDepths(treeParents)),
    [treeParents],
  )

  const painted = useSidebarPainted()
  const reveal = usePaintedExternalStore(subscribeSearchReveal, () => getSearchReveal(server.id))
  const ownReveal = painted && server.id === chamberInstanceId ? reveal : undefined
  const revealSessionId = ownReveal?.sessionId
  const revealFocus = ownReveal?.focus === true && revealSessionId !== undefined

  useLayoutEffect(() => {
    if (revealSessionId === undefined) return
    if (server.connected !== true) return
    const targets = revealFoldTargets(server, revealSessionId, treeParents)
    // The page-level search-reveal map owns the 120s backstop, so an absent target
    // survives a transient/fallback projection and still expires without a consumer.
    if (targets === undefined) return
    updateViewPrefs(prev => {
      let folded = prev.folded
      let changed = false
      for (const workspaceId of targets) {
        const key = `${server.id}/${workspaceId}`
        if (folded[key] !== true) continue
        if (!changed) {
          folded = { ...folded }
          changed = true
        }
        delete folded[key]
      }
      let sourceFolded = prev.sourceFolded
      if (sourceFolded?.[server.id] === true) {
        sourceFolded = { ...sourceFolded }
        delete sourceFolded[server.id]
        changed = true
      }
      if (!changed) return prev
      return { ...prev, folded, ...(sourceFolded === prev.sourceFolded ? {} : { sourceFolded }) }
    })
  }, [revealSessionId, ownReveal, server, treeParents, viewPrefs.folded, viewPrefs.sourceFolded])

  return { treeDepths, revealSessionId, revealFocus }
}
