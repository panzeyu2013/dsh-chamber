import {
  SESSION_STATE_SESSION_ID_MAX_CHARS,
  type SessionStateGoalFact,
  type SessionTurnEnd,
} from '@dsh-chamber/control-plane'
import { isPlainRecord, isWatermark } from '@dsh-chamber/dsh-chamber-wire/json-guards'
import type { StoredRow } from './store-codec.ts'
export function validateRow(value: unknown): StoredRow | null {
  if (!isPlainRecord(value)) return null
  const sessionId = value.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > SESSION_STATE_SESSION_ID_MAX_CHARS)
    return null
  const completedAtSource =
    value.completedAtSource === 'observed' || value.completedAtSource === 'reconstructed'
      ? value.completedAtSource
      : null
  return {
    sessionId,
    running: value.running === true,
    lastRunningAt: isWatermark(value.lastRunningAt) ? value.lastRunningAt : null,
    updatedAt: isWatermark(value.updatedAt) ? value.updatedAt : 0,
    completedAt: isWatermark(value.completedAt) ? value.completedAt : null,
    completedAtSource: completedAtSource !== null && isWatermark(value.completedAt) ? completedAtSource : null,
    lastTurnEnd: validateTurnEnd(value.lastTurnEnd),
    pendingKind: value.pendingKind === 'approval' || value.pendingKind === 'question' ? value.pendingKind : null,
    subagentCount: isWatermark(value.subagentCount) ? value.subagentCount : 0,
    // 派生谱系证据不落盘也不采信：加载后由 store.ts 的 recomputeSubagentEvidence 覆盖重建，这里归零只是篡改兜底。
    subagentRunningCount: 0,
    lineageVerified: false,
    subagentKnown: false,
    present: value.present !== false,
    observedAt: isWatermark(value.observedAt) ? value.observedAt : 0,
    parentSessionId: typeof value.parentSessionId === 'string' ? value.parentSessionId : null,
    origin: value.origin === 'subagent' ? 'subagent' : null,
    // 旧文档（无该字段）按未确认读：保守地等到本进程的首份基线再投递。
    originKnown: value.originKnown === true,
    goal: validateGoalFact(value.goal),
  }
}

function validateGoalFact(value: unknown): SessionStateGoalFact | null | undefined {
  if (value === null) return null
  if (!isPlainRecord(value)) return undefined
  const goalId = value.goalId
  const revision = value.revision
  const phase = value.phase
  if (typeof goalId !== 'string' || goalId.length === 0) return undefined
  if (!isWatermark(revision) || revision < 1) return undefined
  if (phase !== 'active' && phase !== 'paused' && phase !== 'blocked' && phase !== 'complete') return undefined
  const fact: SessionStateGoalFact = { goalId, revision, phase }
  if (isWatermark(value.updatedAt)) fact.updatedAt = value.updatedAt
  return fact
}

function validateTurnEnd(value: unknown): SessionTurnEnd | null {
  if (!isPlainRecord(value)) return null
  const kind = value.kind
  if (
    kind !== 'completed' &&
    kind !== 'aborted' &&
    kind !== 'blocked' &&
    kind !== 'error' &&
    kind !== 'max-tokens' &&
    kind !== 'interrupted'
  )
    return null
  const cause = value.cause
  return {
    kind,
    cause:
      cause === 'user' || cause === 'parent' || cause === 'hook' || cause === 'disposed' || cause === 'legacy'
        ? cause
        : null,
    at: isWatermark(value.at) ? value.at : 0,
    seq: isWatermark(value.seq) ? value.seq : null,
  }
}
