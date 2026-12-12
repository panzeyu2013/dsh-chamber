/**
 * Pure reveal-target planning for the sidebar search jump: which workspace
 * folds (source fold is handled separately) must be opened so the target row
 * can mount, and which checkout-family main row owns a derived row.
 *
 * Kept out of ServerSection (file-budgeted) and DOM-free; the only store read is
 * the workspace git flag that links a registered worktree to its family main.
 */
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { findProjectedRow } from './server-section-model.ts'
import { workspaceFlagOf } from './checkout-row.ts'

/** A target's own row id plus its checkout-family main and every tree ancestor. */
export function revealFoldTargets(
  server: Pick<ChamberServerAggregate, 'id' | 'workspaces'>,
  sessionId: string,
  treeParents: ReadonlyMap<string, string | undefined> | undefined,
): readonly string[] | undefined {
  const hit = findProjectedRow(server as ChamberServerAggregate, sessionId)
  if (hit === undefined) return undefined
  const ids = new Set<string>([hit.workspace.id])
  // A derived checkout row carries familyMainId; a registered worktree carries the
  // same link only through the git flag store, and the default workspace mode has no
  // treeParents. Both sources must contribute the main fold.
  const familyMainIds = new Set<string>()
  for (const id of [hit.workspace.familyMainId, workspaceFlagOf(server.id, hit.workspace)?.mainWorkspaceId]) {
    if (id !== undefined && id !== '') familyMainIds.add(id)
  }
  for (const mainId of familyMainIds) ids.add(mainId)
  // A derived checkout row is not itself a registered tree node; its display
  // parent is the family main. Walk from BOTH so a tree fold above the main is
  // opened too (the checkout id may be absent from the tree map).
  const seen = new Set<string>()
  for (const start of [hit.workspace.id, ...familyMainIds]) {
    if (start === undefined || start === '') continue
    for (
      let parent = treeParents?.get(start);
      parent !== undefined && !seen.has(parent);
      parent = treeParents?.get(parent)
    ) {
      seen.add(parent)
      ids.add(parent)
    }
  }
  return [...ids]
}
