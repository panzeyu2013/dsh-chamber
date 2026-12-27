import { sameClientPluginIsolation } from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'
import type { ExtraModuleRow } from './host-graph.ts'

/** One row this holder currently owns, with the entry id create returned. */
export interface MountedLiveRow {
  row: ExtraModuleRow
  entryId?: string
  /** Created but not yet ACTIVE (waiting on services/dependencies). */
  pending?: boolean
}

/** The pure id-set diff one graph frame produces. */
export interface LiveRowDiff {
  remove: { id: string; mounted: MountedLiveRow }[]
  add: ExtraModuleRow[]
  revChanged: { mounted: MountedLiveRow; incoming: ExtraModuleRow }[]
  recheck: { id: string; mounted: MountedLiveRow }[]
  retained: { mounted: MountedLiveRow; incoming: ExtraModuleRow }[]
}

/**
 * Diff the incoming kept rows against the mounted set. Pure; duplicate incoming
 * ids keep their first occurrence (the kernel would dedupe the combo anyway).
 */
export function diffLiveRows(
  mounted: ReadonlyMap<string, MountedLiveRow>,
  incoming: readonly ExtraModuleRow[],
): LiveRowDiff {
  const byId = new Map<string, ExtraModuleRow>()
  for (const row of incoming) if (!byId.has(row.id)) byId.set(row.id, row)
  const remove: LiveRowDiff['remove'] = []
  for (const [id, entry] of mounted) {
    if (!byId.has(id)) remove.push({ id, mounted: entry })
  }
  const add: ExtraModuleRow[] = []
  const revChanged: LiveRowDiff['revChanged'] = []
  const recheck: LiveRowDiff['recheck'] = []
  const retained: LiveRowDiff['retained'] = []
  for (const [id, row] of byId) {
    const entry = mounted.get(id)
    if (entry === undefined) {
      add.push(row)
      continue
    }
    if (entry.row.rev !== row.rev || !sameClientPluginIsolation(entry.row, row)) {
      revChanged.push({ mounted: entry, incoming: row })
      continue
    }
    if (entry.row.config !== undefined || row.config !== undefined) retained.push({ mounted: entry, incoming: row })
    if (entry.pending === true) recheck.push({ id, mounted: entry })
  }
  return { remove, add, revChanged, recheck, retained }
}

/** Promote each required provider once, preserving both provider priority
 * and the graph order of every other addition. The common path allocates nothing. */
export function orderedAdditions(
  rows: readonly ExtraModuleRow[],
  providers?: readonly string[],
): readonly ExtraModuleRow[] {
  if (!providers?.length || !rows.some(row => row.isolation.script)) return rows
  const remaining = new Map(rows.map(row => [row.id, row]))
  const ordered: ExtraModuleRow[] = []
  for (const id of providers) {
    const row = remaining.get(id)
    if (row) {
      ordered.push(row)
      remaining.delete(id)
    }
  }
  for (const row of remaining.values()) ordered.push(row)
  return ordered
}
