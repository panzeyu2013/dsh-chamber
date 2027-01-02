import type {
  SessionStateGoalFact,
  SessionTurnEnd,
  SessionTurnEndCause,
  SessionTurnEndKind,
} from '@dsh-chamber/dsh-chamber-wire/session-state'
import { parseProjectedGoalFact } from '@dsh-chamber/dsh-chamber-wire/mux-frame'
import { isRecord, isWatermark } from '@dsh-chamber/dsh-chamber-wire/json-guards'

/** One white-listed `session/list` row — a privacy whitelist, not a convenience:
 *  title/cwd/agentPreset/todos and every other projection key must never enter
 *  the observer. The one exception is `projections.values.goal`, projected down
 *  to {@link SessionStateGoalFact}'s goalId/revision/phase/updatedAt — never its
 *  `objective` or `blockedReason`. */
export interface SessionListBaselineItem {
  sessionId: string
  running: boolean
  /** Alpha.1 `SessionSummary.agentAvailable`: whether the Session currently owns
   *  a live Agent. ABSENT = unknown (older host / malformed) — never fabricated;
   *  an `added` summary with `agentAvailable: false` reports a released Agent. */
  agentAvailable?: boolean
  updatedAt: number
  parentSessionId: string | null
  origin: 'subagent' | null
  /** Projected goal fact. The field is ABSENT when `projections.values.goal`
   *  was absent or unparsable (unknown — never silently "no goal"); `null`
   *  when the host explicitly reports no current goal; an object otherwise. */
  goal?: SessionStateGoalFact | null
}

/** Host-to-client logical stream frame (validated subset). */
export type MuxServerFrame =
  | { readonly type: 'item'; readonly streamId: string; readonly value?: unknown }
  | { readonly type: 'end'; readonly streamId: string }
  | {
      readonly type: 'error'
      readonly streamId: string
      readonly error: { readonly code?: string; readonly message?: string }
    }

/** One parsed `$events` downlink frame; the waterfall `request` payload has NO field here. */
export type RemoteEventFrame =
  | { readonly type: 'ready'; readonly clientId: string }
  | { readonly type: 'emit'; readonly event: string; readonly args: readonly unknown[] }
  | { readonly type: 'waterfall'; readonly event: string; readonly eventId: string; readonly agentId: string }
  | { readonly type: 'cancel'; readonly eventId: string }
  | { readonly type: 'unknown' }

/** Parse one host-to-client text frame; null for anything else. */
export function parseMuxServerFrame(text: string): MuxServerFrame | null {
  let decoded: unknown
  try {
    decoded = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(decoded)) return null
  const streamId = decoded.streamId
  if (typeof streamId !== 'string' || streamId.length === 0) return null
  if (decoded.type === 'item') {
    return Object.hasOwn(decoded, 'value')
      ? { type: 'item', streamId, value: decoded.value }
      : { type: 'item', streamId }
  }
  if (decoded.type === 'end') return { type: 'end', streamId }
  if (decoded.type === 'error') {
    const error = isRecord(decoded.error) ? decoded.error : {}
    return {
      type: 'error',
      streamId,
      error: {
        ...(typeof error.code === 'string' ? { code: error.code } : {}),
        ...(typeof error.message === 'string' ? { message: error.message } : {}),
      },
    }
  }
  return null
}

/**
 * Parse one `$events` item value. Known fields are strict, unknown fields are tolerated
 * (upstream may add fields). The waterfall `request` is dropped here.
 */
export function parseRemoteEventFrame(value: unknown): RemoteEventFrame | null {
  if (!isRecord(value)) return null
  if (value.type === 'ready' && typeof value.clientId === 'string' && value.clientId.length > 0) {
    return { type: 'ready', clientId: value.clientId }
  }
  if (value.type === 'emit' && typeof value.event === 'string' && value.event.length > 0) {
    const args = Array.isArray(value.args) ? (value.args as readonly unknown[]) : []
    return { type: 'emit', event: value.event, args }
  }
  if (
    value.type === 'waterfall' &&
    typeof value.event === 'string' &&
    typeof value.eventId === 'string' &&
    value.eventId.length > 0 &&
    typeof value.agentId === 'string' &&
    value.agentId.length > 0
  ) {
    return { type: 'waterfall', event: value.event, eventId: value.eventId, agentId: value.agentId }
  }
  if (value.type === 'cancel' && typeof value.eventId === 'string' && value.eventId.length > 0) {
    return { type: 'cancel', eventId: value.eventId }
  }
  return { type: 'unknown' }
}

/** Project one untrusted `session/list` item through the privacy whitelist. */
export function parseSessionListBaselineItem(value: unknown): SessionListBaselineItem | null {
  if (!isRecord(value)) return null
  const sessionId = value.sessionId
  if (
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    typeof value.running !== 'boolean' ||
    !isWatermark(value.updatedAt)
  )
    return null
  const parentSessionId =
    typeof value.parentSessionId === 'string' && value.parentSessionId.length > 0
      ? value.parentSessionId
      : typeof value.parent === 'string' && value.parent.length > 0
        ? value.parent
        : null
  const item: SessionListBaselineItem = {
    sessionId,
    running: value.running,
    updatedAt: value.updatedAt,
    parentSessionId,
    origin: value.origin === 'subagent' ? 'subagent' : null,
  }
  // Alpha.1 agent availability: only a real boolean is a fact; absence stays unknown.
  if (typeof value.agentAvailable === 'boolean') item.agentAvailable = value.agentAvailable
  // The key stays ABSENT for unknown (never `goal: undefined`), so "unknown"
  // and "explicitly no goal" remain distinguishable downstream.
  const goal = parseProjectedGoalFact(value)
  if (goal !== undefined) item.goal = goal
  return item
}

/** Distinguish a valid empty list from an incomplete response. Only a
 * complete baseline may retire sessions missing from the new roster. */
export function parseSessionListBaselineItems(value: unknown): SessionListBaselineItem[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null
  const items: SessionListBaselineItem[] = []
  for (const raw of value.items) {
    const item = parseSessionListBaselineItem(raw)
    if (item === null) return null
    items.push(item)
  }
  return items
}

const TURN_END_KINDS: ReadonlySet<string> = new Set<SessionTurnEndKind>([
  'completed',
  'aborted',
  'blocked',
  'error',
  'max-tokens',
  'interrupted',
])
const TURN_END_CAUSES: ReadonlySet<string> = new Set<SessionTurnEndCause>([
  'user',
  'parent',
  'hook',
  'disposed',
  'legacy',
])

export function turnEndFromRecord(record: unknown, now: () => number): SessionTurnEnd | null {
  if (!isRecord(record)) return null
  const event = isRecord(record.event) ? record.event : record
  if (event.type !== 'turn/end') return null
  const data = isRecord(event.data) ? event.data : null
  const reason = data !== null && isRecord(data.reason) ? data.reason : null
  if (reason === null || typeof reason.kind !== 'string' || !TURN_END_KINDS.has(reason.kind)) return null
  const nested = isRecord(reason.reason) ? reason.reason : null
  const cause =
    nested !== null && typeof nested.kind === 'string' && TURN_END_CAUSES.has(nested.kind)
      ? (nested.kind as SessionTurnEndCause)
      : null
  return {
    kind: reason.kind as SessionTurnEndKind,
    cause,
    at: now(),
    seq: isWatermark(event.seq) ? event.seq : null,
  }
}
