/**
 * An anchored workspace creation can reach workspace/follow before the unary reply.
 * Hold only the prepended row at the requested position until the host reports its
 * final order. The response replaces the request path with a workspace id. Git
 * checkouts are derived separately and do not enter this ledger (design 05 §2.2.1).
 */
import type { InstanceAggregate, WorkspaceRow } from './instance-api.ts'
import { canonicalPathKey } from './derive.ts'
import { filterLedgerRows, forgetLedgerSources, setLedgerRows, sweepLedger } from './ledger.ts'
import { assertSingletonModule } from './singleton.ts'

assertSingletonModule('workspace-placement')

function isHostWorkspace(row: WorkspaceRow): boolean {
  return row.synthetic !== true && row.kind !== 'checkout'
}

/** One pre-registered placement intent (see the module header). */
export interface PendingWorkspacePlacement {
  /** Request path. Used only during the interval before workspaceId is known. */
  path: string
  afterWorkspaceId: string
  workspaceId?: string
  at: number
}

/** Pending placement intents keyed by source id. Absent key = nothing pending. */
export type WorkspacePlacementLedger = Readonly<Record<string, readonly PendingWorkspacePlacement[]>>

// Bound a lost reply or follow update independently of the workspace echo.
export const PENDING_PLACEMENT_TTL_MS = 120_000

/**
 * A request replaces only an unconfirmed intent for its path. A reply also
 * supersedes any previous placement of its id, even if its directory changed.
 */
export function recordWorkspacePlacement(
  ledger: WorkspacePlacementLedger,
  sourceId: string,
  placement: Omit<PendingWorkspacePlacement, 'at'>,
  now: number,
): WorkspacePlacementLedger {
  const key = canonicalPathKey(placement.path)
  const kept = (ledger[sourceId] ?? []).filter(row =>
    row.workspaceId === undefined ? canonicalPathKey(row.path) !== key : row.workspaceId !== placement.workspaceId,
  )
  return setLedgerRows(ledger, sourceId, [...kept, { ...placement, at: now }])
}

/** Drop intents older than the TTL (identity-preserving when nothing expired). */
export function sweepPendingPlacements(ledger: WorkspacePlacementLedger, now: number): WorkspacePlacementLedger {
  return sweepLedger(ledger, row => now - row.at >= PENDING_PLACEMENT_TTL_MS)
}

// An id-less failure can cancel a request, never a confirmed sibling on the same path.
export function removePendingPlacement(
  ledger: WorkspacePlacementLedger,
  sourceId: string,
  key: { workspaceId?: string; path?: string },
): WorkspacePlacementLedger {
  if (key.workspaceId !== undefined) {
    return filterLedgerRows(ledger, sourceId, row => row.workspaceId !== key.workspaceId)
  }
  const pathKey = key.path === undefined || key.path === '' ? undefined : canonicalPathKey(key.path)
  if (pathKey === undefined) return ledger
  return filterLedgerRows(
    ledger,
    sourceId,
    row => row.workspaceId !== undefined || canonicalPathKey(row.path) !== pathKey,
  )
}

/**
 * Only an observed, off-head host id confirms a move. A delayed snapshot
 * may carry the anchor but still omit the new id, even after the create reply.
 */
export function reconcilePendingPlacements(
  ledger: WorkspacePlacementLedger,
  sourceId: string,
  authoritative: readonly WorkspaceRow[],
): WorkspacePlacementLedger {
  if (ledger[sourceId] === undefined) return ledger
  const real = authoritative.filter(isHostWorkspace)
  const head = real[0]
  if (head === undefined) return ledger
  const ids = new Set(real.map(row => row.workspaceId))
  return filterLedgerRows(
    ledger,
    sourceId,
    ({ workspaceId, afterWorkspaceId }) =>
      ids.has(afterWorkspaceId) &&
      (workspaceId === undefined || !ids.has(workspaceId) || workspaceId === head.workspaceId),
  )
}

/** Retire the intents of sources that left the registry (same-id re-add = new generation). */
export function forgetPendingPlacements(
  ledger: WorkspacePlacementLedger,
  retired: ReadonlySet<string>,
): WorkspacePlacementLedger {
  return forgetLedgerSources(ledger, retired)
}

/** Move at most the original head. A confirmed id always wins over a path hint. */
export function withWorkspacePlacements(
  aggregate: InstanceAggregate,
  pending: readonly PendingWorkspacePlacement[] | undefined,
): InstanceAggregate {
  if (aggregate.state !== 'ok' || !pending?.length) return aggregate
  const rows = aggregate.workspaces
  const head = rows.find(isHostWorkspace)
  if (head === undefined) return aggregate
  const confirmed = pending.find(entry => entry.workspaceId === head.workspaceId)
  const intent =
    confirmed ??
    pending.find(
      entry => entry.workspaceId === undefined && canonicalPathKey(entry.path) === canonicalPathKey(head.path),
    )
  if (intent === undefined) return aggregate
  const anchor = rows.findIndex(row => isHostWorkspace(row) && row.workspaceId === intent.afterWorkspaceId)
  const from = rows.indexOf(head)
  if (anchor <= from) return aggregate
  const workspaces = [...rows]
  workspaces.splice(from, 1)
  // Removing the head shifted the anchor one position to the left.
  workspaces.splice(anchor, 0, head)
  return { ...aggregate, workspaces }
}
