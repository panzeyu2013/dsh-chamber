/** Per-source sort menu and inline workspace rename. */

import { useEffect, useLayoutEffect, useState } from 'react'
import { usePaintedSourceSearch } from './sidebar-painted.ts'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { renameWorkspaceForSource } from '@dsh-chamber/dsh-chamber-client-core/workspace-mutations'
import type { RenameTarget } from './sidebar-context.ts'
import type { RunAction } from './sidebar-root-actions.ts'

export function useSidebarMenus({
  servers,
  runAction,
  painted,
  collapsed,
}: {
  servers: readonly ChamberServerAggregate[]
  runAction: RunAction
  /** Shell-level hook: it runs ABOVE SidebarPaintedContext, so the gate is passed in. */
  painted: boolean
  collapsed: boolean
}) {
  const [renaming, setRenaming] = useState<RenameTarget | null>(null)

  // Sort menu open state — DEDICATED (sourceId | null), not a `menuOpen` key: a
  // `${sourceId}/…` key could collide with a real workspace's key (workspace ids are
  // wire directory names — one could be literally `sort`); it also allows only ONE sort menu.
  const [sortMenuOpen, setSortMenuOpen] = useState<string | null>(null)
  // Drop the intent when its seat disappears. The retained shell must not
  // reopen an old menu on return, reconnect or sidebar expansion.
  const canShowMenu = painted && !collapsed
  // Only the open menu's source and its capsule visibility can affect the anchor.
  const searchExpanded = usePaintedSourceSearch(sortMenuOpen, search => search?.expanded === true, canShowMenu)
  useLayoutEffect(() => {
    if (sortMenuOpen === null) return
    const server = servers.find(candidate => candidate.id === sortMenuOpen)
    if (!canShowMenu || server?.connected !== true || (server.aggregateError !== undefined && !searchExpanded)) {
      setSortMenuOpen(null)
    }
  }, [canShowMenu, servers, sortMenuOpen, searchExpanded])

  // A rename armed on a row that leaves the projection (workspace deleted elsewhere,
  // source snapshot dropped / disconnect) must not stay armed invisibly — it would
  // re-materialize the stale form (with its typed text) when the id reappears.
  useEffect(() => {
    if (renaming === null) return
    const server = servers.find(candidate => candidate.id === renaming.sourceId)
    const alive =
      server?.sourceFingerprint === renaming.sourceFingerprint &&
      server.workspaces.some(workspace => workspace.id === renaming.id)
    if (!alive) setRenaming(null)
  }, [servers, renaming])

  const commitRename = (): void => {
    if (renaming === null) return
    const target = renaming
    setRenaming(null)
    runAction(`${target.sourceId}/workspace/${target.id}/rename`, async () => {
      // The PATCH half of the workspace echo: an echo row's title is `basenameOf(path)`,
      // so on a source whose shell is not mounted the rename looks like a no-op until
      // the mount push arrives; published by the single funnel with the wire call.
      await renameWorkspaceForSource(target.sourceId, target.id, target.value, target.sourceFingerprint)
      chamberBridge.requestRefresh(target.sourceId)
    })
  }
  return {
    renaming,
    setRenaming,
    sortMenuOpen: canShowMenu ? sortMenuOpen : null,
    setSortMenuOpen,
    commitRename,
  }
}
