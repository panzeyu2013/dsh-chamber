/**
 * Persisted session-state document shape + row codec: the internal row/document types,
 * the goal whitelist/merge rules, the wire projection and the row factory. These are
 * pure functions over a row and a goal fact (no store closure), split out of store.ts
 * so the persisted shape is reviewable on its own.
 */
import { evidenceWireFields } from './subagent-evidence.ts'
import type { SessionStateGoalFact, SessionStateRow } from '@dsh-chamber/control-plane'
/** Internal row = wire row + persistence/observer-only fields (toWireRow projects it; nothing sensitive is added). */
import type { StoredRow } from './store-types.ts'
export type { StoredRow, PersistedStoredRow, StoredHost, SessionStateDocument } from './store-types.ts'
/** Whitelisted clone of one goal fact. Only the five contract fields can
 *  survive, so a smuggled `objective`/`blockedReason` (or any future host
 *  field) can never reach the wire or the persisted document. */
export function cloneGoalFact(goal: SessionStateGoalFact): SessionStateGoalFact {
  const fact = persistedGoalFact(goal)
  if (goal.activation !== undefined) fact.activation = goal.activation
  return fact
}

/** Persisted projection of one goal fact: `activation` is process-local and
 *  must never reach the snapshot document (v5 §6 P2a: a restart clears it back
 *  to unknown). */
export function persistedGoalFact(goal: SessionStateGoalFact): SessionStateGoalFact {
  const fact: SessionStateGoalFact = { goalId: goal.goalId, revision: goal.revision, phase: goal.phase }
  if (goal.updatedAt !== undefined) fact.updatedAt = goal.updatedAt
  return fact
}

/** Exact equality of two goal facts (undefined/null are distinct values). */
function sameGoalFact(
  left: SessionStateGoalFact | null | undefined,
  right: SessionStateGoalFact | null | undefined,
): boolean {
  if (left === null || left === undefined || right === null || right === undefined) return left === right
  return (
    left.goalId === right.goalId &&
    left.revision === right.revision &&
    left.phase === right.phase &&
    left.updatedAt === right.updatedAt &&
    left.activation === right.activation
  )
}

/**
 * Merge one baseline/add goal fact into a row.
 *  - absent (`undefined`) keeps the last known fact: a missing projection key
 *    is unknown and must never overwrite knowledge with ignorance;
 *  - `null` clears the fact (the host explicitly reports no goal);
 *  - an object refreshes identity/phase/watermark while PRESERVING the
 *    process-local activation when the goalId is unchanged (the baseline never
 *    carries activation; overwriting would erase what the event taught us).
 * @returns whether the stored fact changed (delta emission input).
 */
export function mergeGoalFact(row: StoredRow, goal: SessionStateGoalFact | null | undefined): boolean {
  if (goal === undefined) return false
  const previous = row.goal
  if (goal === null) {
    if (previous === null) return false
    row.goal = null
    return true
  }
  const activation =
    previous !== undefined && previous !== null && previous.goalId === goal.goalId ? previous.activation : undefined
  const next = cloneGoalFact(goal)
  if (activation !== undefined) next.activation = activation
  if (sameGoalFact(previous, next)) return false
  row.goal = next
  return true
}

/** Wire projection of one internal row (exact frozen field set/order; `goal`
 *  is a post-freeze additive field and stays ABSENT while unknown). */
export function toWireRow(row: StoredRow): SessionStateRow {
  return {
    sessionId: row.sessionId,
    running: row.running,
    pendingKind: row.pendingKind,
    subagentCount: row.subagentCount,
    subagentRunningCount: row.subagentRunningCount,
    ...evidenceWireFields(row),
    updatedAt: row.updatedAt,
    completedAt: row.completedAt,
    completedAtSource: row.completedAtSource,
    lastRunningAt: row.lastRunningAt,
    lastTurnEnd: row.lastTurnEnd,
    ...(row.goal === undefined ? {} : { goal: row.goal === null ? null : cloneGoalFact(row.goal) }),
    // 这一行事实的观察时刻（观察者时钟，host 域）。
    factAt: row.observedAt,
  }
}

export function createStoredRow(sessionId: string, at: number): StoredRow {
  return {
    sessionId,
    running: false,
    lastRunningAt: null,
    updatedAt: 0,
    completedAt: null,
    completedAtSource: null,
    lastTurnEnd: null,
    pendingKind: null,
    subagentCount: 0,
    subagentRunningCount: 0,
    lineageVerified: false,
    subagentKnown: false,
    present: true,
    observedAt: at,
    parentSessionId: null,
    origin: null,
    originKnown: false,
  }
}
