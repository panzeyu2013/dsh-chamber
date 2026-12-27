/**
 * Workspace creation echo — the local half of "新建工作区应立刻可见".
 * (design 05 §2.2 revision). The workspace-side sibling of session-echo.ts.
 *
 * WHY: the per-source project is authoritative only while that source's shell is
 * MOUNTED (the official `workspace/follow` baseline is the only wire source of
 * workspace identity). An unmounted source has only the unary fallback
 * (`session.list` + cwd-derived SYNTHETIC groups), and a workspace created a
 * moment ago has NO sessions — it appears in no session's cwd, so it is
 * structurally INVISIBLE until a mount; a previously-pushed source never
 * unary-polls its workspace set again.
 *
 * The echo closes that window with the fact the user's action produced: a
 * successful `workspace.create` returns the HOST workspace id, projected locally
 * while the authoritative baseline converges. NOT a second source of truth: an
 * authoritative row with the same `workspaceId` wins and drops the pending entry
 * ({@link reconcilePendingWorkspaces}); a cwd-derived SYNTHETIC row for the same
 * unambiguous path is replaced in place (real id wins, its `sessionIds` carried over or the
 * directory's sessions would fall into 未分组 for the whole TTL) — the swap
 * changes the row identity, so per-workspace view prefs keyed
 * `sourceId/workspaceId` do not follow it (cosmetic, one-time); a real row with
 * the same path but another id is a different workspace and neither suppresses
 * nor retires the echo (v3 allows shared main directories). The sidebar's own
 * delete/rename of that workspace are echoed too ({@link removePendingWorkspace},
 * {@link renamePendingWorkspace}) — without them a create → delete leaves a GHOST
 * row no mount push could retire, and a rename looks like a no-op (an echo's
 * title is `basenameOf(path)`). Entries expire and retire with their source, so
 * a create whose convergence never arrives cannot pin a phantom row. The ledger
 * is renderer-local App state (never persisted, never polled).
 */
import type { InstanceAggregate, WorkspaceRow } from './instance-api.ts'
import { basenameOf } from './instance-api.ts'
import { canonicalPathKey } from './derive.ts'
import { filterLedgerRows, forgetLedgerSources, mapLedgerRows, setLedgerRows, sweepLedger } from './ledger.ts'
import { assertSingletonModule } from './singleton.ts'

assertSingletonModule('workspace-echo')

/** One echoed workspace creation (host id + path, plus its TTL anchor). */
export interface PendingWorkspace {
  workspaceId: string
  path: string
  /** The creation hint or path basename, replaced on rename. */
  title: string
  at: number
  /** Optional host workspace id to insert after. Absent or unknown anchors append. */
  afterWorkspaceId?: string
}

/** Pending echoes keyed by source id. Absent key = nothing pending. */
export type WorkspaceEchoLedger = Readonly<Record<string, readonly PendingWorkspace[]>>

/**
 * How long an unconfirmed echo may stay in the projection. Convergence is a
 * MOUNT, which has no bounded deadline, so the TTL is a leak guard: a workspace
 * created elsewhere then deleted on the host would otherwise keep a dead row
 * until remount. Ten minutes is far beyond any realistic "click and look" delay.
 */
export const PENDING_WORKSPACE_TTL_MS = 600_000

/** Project one pending echo into the wire row shape the aggregate carries. */
export function workspaceEchoRow(pending: PendingWorkspace): WorkspaceRow {
  return {
    workspaceId: pending.workspaceId,
    path: pending.path,
    title: pending.title,
    sessionIds: [],
    createdAt: '',
    updatedAt: '',
  }
}

/**
 * Record one successful `workspace.create`. Idempotent per host workspaceId: the
 * host reuses an existing registration at the same path (`created: false`) and may
 * return the same host id twice, so an equal re-record replaces the previous entry
 * instead of stacking. The replacement always rebuilds the ledger — including a
 * byte-identical re-record, whose TTL anchor is refreshed — and runs once per
 * create, never per render or clock tick.
 */
export function recordPendingWorkspace(
  ledger: WorkspaceEchoLedger,
  sourceId: string,
  created: { workspaceId: string; path: string; afterWorkspaceId?: string; title?: string },
  now: number,
): WorkspaceEchoLedger {
  const rows = ledger[sourceId] ?? []
  const next: PendingWorkspace = {
    workspaceId: created.workspaceId,
    path: created.path,
    title: created.title ?? basenameOf(created.path),
    at: now,
    // Sparse on purpose: an anchor-less create keeps the entry shape byte-identical.
    ...(created.afterWorkspaceId === undefined ? {} : { afterWorkspaceId: created.afterWorkspaceId }),
  }
  // The anchor is refreshed even when the entry is otherwise identical: this runs
  // once per create, and a stale anchor would make a fresh action's echo expire early.
  const kept = rows.filter(row => row.workspaceId !== created.workspaceId)
  return setLedgerRows(ledger, sourceId, [...kept, next])
}

/** Drop echoes older than the TTL (identity-preserving when nothing expired). */
export function sweepPendingWorkspaces(ledger: WorkspaceEchoLedger, now: number): WorkspaceEchoLedger {
  return sweepLedger(ledger, row => now - row.at >= PENDING_WORKSPACE_TTL_MS)
}

/**
 * Drop every echo the given AUTHORITATIVE workspace list already covers by its
 * host `workspaceId`. A real workspace on the same path under another id is a
 * different workspace and never retires the echo; synthetic groups carry no host
 * identity and cannot retire it either.
 */
export function reconcilePendingWorkspaces(
  ledger: WorkspaceEchoLedger,
  sourceId: string,
  authoritative: readonly WorkspaceRow[],
): WorkspaceEchoLedger {
  if (ledger[sourceId] === undefined) return ledger
  const ids = hostWorkspaceIds(authoritative)
  return filterLedgerRows(ledger, sourceId, row => !ids.has(row.workspaceId))
}

function hostWorkspaceIds(rows: readonly WorkspaceRow[]): Set<string> {
  const ids = new Set<string>()
  for (const row of rows) {
    if (row.synthetic !== true && row.kind !== 'checkout') ids.add(row.workspaceId)
  }
  return ids
}

/**
 * Retire the echo of one DELETED workspace — the withdraw half. Matching is by
 * the host `workspaceId` only: a same-path row with another id is a different
 * workspace (v3 allows shared main directories) and must keep its echo. The
 * delete fact always carries the real workspace id. Identity-preserving when
 * nothing matches, so the App's signature gate stays quiet on a redundant fact.
 */
export function removePendingWorkspace(
  ledger: WorkspaceEchoLedger,
  sourceId: string,
  workspaceId: string,
): WorkspaceEchoLedger {
  if (ledger[sourceId] === undefined) return ledger
  return filterLedgerRows(ledger, sourceId, row => row.workspaceId !== workspaceId)
}

/**
 * Patch the title of one echo after a successful `workspace.rename` — the patch
 * half. An echo row's title is its path basename, so this is the only way a
 * renamed workspace shows its new name before the source mounts.
 * Identity-preserving when the source/id is absent or the title already matches.
 */
export function renamePendingWorkspace(
  ledger: WorkspaceEchoLedger,
  sourceId: string,
  workspaceId: string,
  title: string,
): WorkspaceEchoLedger {
  return mapLedgerRows(ledger, sourceId, row =>
    row.workspaceId !== workspaceId || row.title === title ? row : { ...row, title },
  )
}

/** Retire the echoes of sources that left the registry (same-id re-add = new generation). */
export function forgetPendingWorkspaces(
  ledger: WorkspaceEchoLedger,
  retired: ReadonlySet<string>,
): WorkspaceEchoLedger {
  return forgetLedgerSources(ledger, retired)
}

/**
 * Project one aggregate WITH its pending echoes merged in. Pure — the aggregate is
 * never mutated, so the echo disappears with the ledger entry;
 * identity-preserving when there is nothing to add or replace, which keeps the
 * sidebar publish signature stable across derive passes.
 *
 * A synthetic group keeps its place only if exactly one host workspace
 * matches its directory. A shared directory cannot identify an owner.
 */
export function withWorkspaceEcho(
  aggregate: InstanceAggregate,
  pending: readonly PendingWorkspace[] | undefined,
): InstanceAggregate {
  if (pending === undefined || pending.length === 0) return aggregate
  // Only a committed ok aggregate carries a real workspace list; error and
  // not-connected render their own state.
  if (aggregate.state !== 'ok') return aggregate
  const rows = aggregate.workspaces
  const ids = hostWorkspaceIds(rows)
  const additions = new Map<string, PendingWorkspace>()
  for (const entry of pending) {
    if (!ids.has(entry.workspaceId)) additions.set(entry.workspaceId, entry)
  }
  if (additions.size === 0) return aggregate

  // Match display-only groups only when there is one candidate, counting
  // both confirmed rows and other pending creations with the same path.
  const placed = [...rows]
  if (rows.some(row => row.synthetic === true)) {
    const byPath = new Map<string, PendingWorkspace | undefined>()
    for (const row of rows) {
      if (row.synthetic !== true) byPath.set(canonicalPathKey(row.path), undefined)
    }
    for (const entry of additions.values()) {
      const key = canonicalPathKey(entry.path)
      byPath.set(key, byPath.has(key) ? undefined : entry)
    }
    for (const [index, row] of rows.entries()) {
      if (row.synthetic !== true) continue
      const echo = byPath.get(canonicalPathKey(row.path))
      if (echo === undefined || !additions.delete(echo.workspaceId)) continue
      placed[index] = { ...workspaceEchoRow(echo), sessionIds: row.sessionIds }
    }
  }
  const tail: WorkspaceRow[] = []
  const byAnchor = new Map<string, WorkspaceRow[]>()
  for (const entry of additions.values()) {
    const row = workspaceEchoRow(entry)
    if (entry.afterWorkspaceId === undefined) {
      tail.push(row)
      continue
    }
    const block = byAnchor.get(entry.afterWorkspaceId)
    if (block === undefined) byAnchor.set(entry.afterWorkspaceId, [row])
    else block.push(row)
  }
  for (const [anchor, block] of byAnchor) {
    const anchorIndex = placed.findIndex(candidate => candidate.workspaceId === anchor)
    if (anchorIndex === -1) {
      tail.push(...block)
      continue
    }
    placed.splice(anchorIndex + 1, 0, ...block)
  }
  placed.push(...tail)
  return { ...aggregate, workspaces: placed }
}
