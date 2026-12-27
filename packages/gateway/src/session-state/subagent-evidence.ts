/**
 * Gateway evidence (design 17 §10.7). Presence counts direct children on
 * the wire. Running counts include nested delegation. Older readers treat
 * verified presence as busy, so only positive counts carry verification.
 */
import { aggregateSubagentLineage } from '@dsh-chamber/dsh-chamber-wire/session-index'

/** Structural row shape the evidence math needs (store-types.ts owns the real type;
 *  keeping this module import-free of it breaks the codec <-> evidence type cycle). */
export interface EvidenceRow {
  sessionId: string
  present: boolean
  origin: 'subagent' | null
  parentSessionId: string | null
  running: boolean
  subagentCount: number
  subagentRunningCount: number
  lineageVerified: boolean
  subagentKnown: boolean
}

/**
 * Recompute every parent's evidence from the current rows and write it back.
 * @param rows - the store's row table (mutated in place).
 * @param baselinesApplied - successful complete baselines applied in THIS process.
 * @param markDirty - callback for each WIRE-VISIBLE change (never a no-op rewrite).
 */
export function recomputeSubagentEvidence<Row extends EvidenceRow>(
  rows: ReadonlyMap<string, Row>,
  baselinesApplied: number,
  markDirty: (row: Row) => void,
) {
  const presence = new Map<string, number>()
  const edges = new Map<string, string>()
  let verified = baselinesApplied > 0
  let invalid = false
  for (const row of rows.values()) {
    if (!row.present || row.origin !== 'subagent') continue
    if (!row.parentSessionId || row.parentSessionId === row.sessionId) {
      // A subagent row without a usable parent edge means the lineage is not judgeable.
      verified = false
      invalid = true
      continue
    }
    presence.set(row.parentSessionId, (presence.get(row.parentSessionId) ?? 0) + 1)
    edges.set(row.sessionId, row.parentSessionId)
  }
  const { descendants, cyclic } = aggregateSubagentLineage(edges, id => rows.get(id)?.running === true)
  if (cyclic) {
    verified = false
    invalid = true
  }
  // The aggregate only depends on delegated rows. A top-level row can
  // appear after its children or reappear after removal without changing it.
  function project(row: Row): void {
    const nextPresence = presence.get(row.sessionId) ?? 0
    const nextRunning = descendants.get(row.sessionId)?.runningCount ?? 0
    const nextVerified = verified && nextRunning > 0
    const nextKnown = !verified && nextPresence > 0
    if (
      nextPresence === row.subagentCount &&
      nextRunning === row.subagentRunningCount &&
      nextVerified === row.lineageVerified &&
      nextKnown === row.subagentKnown
    )
      return
    row.subagentCount = nextPresence
    row.subagentRunningCount = nextRunning
    row.lineageVerified = nextVerified
    row.subagentKnown = nextKnown
    markDirty(row)
  }
  for (const row of rows.values()) project(row)
  // 首基线前 known=fail-closed 是设计行为；已有成功基线后的坏谱系才是异常（调用方记日志）。
  return { project, invalid: invalid && baselinesApplied > 0 }
}

/**
 * Wire fields for the derived evidence (design 17 §10.7). `lineageVerified` is already
 * stored gated on `running > 0` (see the module note), so no extra compatibility gate is
 * needed here: old readers only see it where their presence-based reading is correct.
 */
export function evidenceWireFields(row: EvidenceRow): { lineageVerified?: true; subagentKnown?: true } {
  const fields: { lineageVerified?: true; subagentKnown?: true } = {}
  if (row.lineageVerified) fields.lineageVerified = true
  if (row.subagentKnown) fields.subagentKnown = true
  return fields
}
